import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  fallbackAiReply,
  generateAiReply,
  isAiControlRequest,
  safeVoteContext,
  withoutSecrets,
} from "./_ai.js";
import {
  battleText,
  bindLineIdentity,
  isLineSubscribed,
  lineIdentity,
  lineTargetForUser,
  pushLineText,
  redis,
  replyLineMessage,
  subscribeLineTarget,
  todayVoteStatus,
  unsubscribeLineTarget,
  voteDetailsText,
} from "./_daily.js";

export const config = { api: { bodyParser: false } };

async function rawRequestBody(req) {
  if (typeof req.body === "string") return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString("utf8");
  if (req.body && typeof req.body === "object") return JSON.stringify(req.body);
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function validSignature(rawBody, signature) {
  const secret = process.env.LINE_CHANNEL_SECRET;
  if (!secret || !signature) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const received = Buffer.from(signature, "base64");
  return (
    expected.length === received.length && timingSafeEqual(expected, received)
  );
}

function sourceTarget(source = {}) {
  return source.userId || source.groupId || source.roomId || "";
}

const helpText = [
  "小葉葉｜可用功能",
  "「戰況」查看今日領先餐廳、雙方票數與共同選擇。",
  "「催票」提醒尚未投票的另一位。",
  "也可以直接說「請小蘇蘇投票」或「請提醒威威，今天想吃○○」。",
  "投票網站：https://what-to-eat-chi-pink.vercel.app/",
].join("\n");

const nudgePattern =
  /^(?:請\s*)?(?:幫我\s*)?(?:使用\s*催票功能\s*)?(?:提醒\s*(威威|小蘇蘇)(?:\s*(?:快來)?投票)?|(?:向\s*)?(威威|小蘇蘇)\s*催票|催票\s*(威威|小蘇蘇))(?:(?:\s*[,，:：]\s*|\s*)今天\s*想吃\s*(.+?))?[。！!]*$/u;
const askPersonToVote =
  /^(?:麻煩\s*|請\s*(?:幫我\s*)?|幫我\s*)(?:請\s*|叫\s*|催\s*)?(威威|小蘇蘇)\s*(?:快(?:點|來)\s*|記得\s*|去\s*|來\s*)?投票(?:\s*一下)?(?:\s*吧)?(?:(?:\s*[,，:：]\s*|\s*)今天\s*想吃\s*(.+?))?[。！!]*$/u;
const todayClarification = /^(?:今天|今大)[?？。！!]*$/u;
const dinnerQuestion =
  /^(?:今天|今晚|今天晚上)(?:想吃|要吃|吃)(?:什麼|哪[間家])(?:好|呢|啊|呀)?[?？。！!]*$/u;

function parseNudge(message, command) {
  if (/^(?:(?:請)?幫我|麻煩|請)?催票(?:一下)?[。！!]*$/u.test(command))
    return {};
  if (isAiControlRequest(message)) return null;
  const politeRequest = message.match(/^可以\s*((?:請|幫我).+?)\s*嗎[？?]?$/u);
  const direct = (politeRequest?.[1] || message).match(askPersonToVote);
  if (direct) return { recipient: direct[1], restaurant: direct[2]?.trim() };
  const match = message.match(nudgePattern);
  if (!match) return null;
  return {
    recipient: match[1] || match[2] || match[3],
    restaurant: match[4]?.trim(),
  };
}

async function handleNudge(event, nudge) {
  const { source, replyToken } = event;
  const reply = (text) => replyLineMessage(replyToken, text);
  if (source?.type !== "user" || !source.userId) {
    await reply("請在與小葉葉的LINE一對一聊天使用催票。");
    return;
  }
  const sender = source.userId;
  const { restaurant, recipient } = nudge;
  if (
    restaurant !== undefined &&
    (!/^[\p{L}\p{N} ・·&'’()（）-]{1,48}$/u.test(restaurant) ||
      restaurant !== withoutSecrets(restaurant, [sender, replyToken]))
  ) {
    await reply("餐廳請只填店名，不附連結或其他內容。這次沒有發送。");
    return;
  }
  const identity = await lineIdentity(sender);
  if (
    !["威威", "小蘇蘇"].includes(identity) ||
    (await lineTargetForUser(identity)) !== sender
  ) {
    await reply("請先完成綁定：傳「我是威威」或「我是小蘇蘇」。");
    return;
  }
  const other = identity === "威威" ? "小蘇蘇" : "威威";
  if (recipient && recipient !== other) {
    await reply(
      `你是${identity}，催票只能提醒另一位（${other}）。這次沒有發送。`,
    );
    return;
  }
  const status = await todayVoteStatus();
  if (status.counts[identity] === 0) {
    await reply("請先完成自己的投票，再使用催票功能。");
    return;
  }
  if (status.counts[other] > 0) {
    await reply(`${other}今天已投票，不會重複提醒。\n\n${battleText(status)}`);
    return;
  }
  const recipientTarget = await lineTargetForUser(other);
  if (
    !/^U[\da-f]{32}$/i.test(recipientTarget || "") ||
    recipientTarget === sender ||
    (await lineIdentity(recipientTarget)) !== other ||
    !(await isLineSubscribed(recipientTarget))
  ) {
    await reply(`${other}尚未完成LINE綁定或未訂閱，目前無法提醒。`);
    return;
  }

  // LINE can redeliver a webhook even after the push has already been sent.
  if (event.webhookEventId) {
    const id = createHash("sha256").update(event.webhookEventId).digest("hex");
    const claimed = await redis(
      "SET",
      `whattoeat:nudge:${id}`,
      "1",
      "NX",
      "EX",
      86400,
    );
    if (claimed !== "OK") return;
  }
  const text = restaurant
    ? `${identity}今天想吃「${restaurant}」，想請${other}也投票選一下。\n投票：https://what-to-eat-chi-pink.vercel.app/`
    : `${identity}已完成投票，想請${other}也選擇今天想吃的餐廳。`;
  try {
    await pushLineText(text, [recipientTarget]);
  } catch {
    await reply(
      `LINE未確認送出給${other}。請先確認對方有沒有收到，再決定是否重試。`,
    );
    return;
  }
  await reply(
    `已提醒${other}投票${restaurant ? `，並附上「${restaurant}」` : ""}。`,
  );
}

async function optionalChatContext(read) {
  let timer;
  try {
    return await Promise.race([
      read(),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), 1200);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function handleEvent(event) {
  const target = sourceTarget(event.source);
  if (!target) return;
  if (event.type === "follow" || event.type === "join") {
    await subscribeLineTarget(target);
    if (event.replyToken)
      await replyLineMessage(
        event.replyToken,
        `已訂閱「吃什麼勒」，平日 15:00 會收到投票提醒，17:10 左右會收到投票速報。\n\n${helpText}`,
      );
    return;
  }
  if (event.type === "unfollow" || event.type === "leave") {
    await unsubscribeLineTarget(target);
    return;
  }
  if (event.type !== "message" || event.message?.type !== "text") return;
  const message = event.message.text.trim();
  const command = message.replace(/\s+/g, "");
  if (["功能", "說明", "help"].includes(command.toLowerCase())) {
    await replyLineMessage(event.replyToken, helpText);
    return;
  }
  const identityMatch = command.match(
    /^\u6211\u662f(\u5a01\u5a01|\u5c0f\u8607\u8607)$/,
  );
  if (identityMatch) {
    await bindLineIdentity(target, identityMatch[1]);
    await replyLineMessage(
      event.replyToken,
      `\u8a18\u4f4f\u4e86\uff0c\u4f60\u662f${identityMatch[1]}\u3002\u4e4b\u5f8c\u50ac\u7968\u6703\u7cbe\u6e96\u901a\u77e5\u53e6\u4e00\u4f4d\u3002`,
    );
  } else if (command === "\u8a02\u95b1") {
    await subscribeLineTarget(target);
    await replyLineMessage(
      event.replyToken,
      `訂閱成功！平日 15:00 會收到投票提醒，17:10 左右會收到目前最高票餐廳。\n\n${helpText}`,
    );
  } else if (command === "\u53d6\u6d88\u8a02\u95b1") {
    await unsubscribeLineTarget(target);
    await replyLineMessage(
      event.replyToken,
      "\u5df2\u53d6\u6d88\u8a02\u95b1\uff0c\u4e4b\u5f8c\u4e0d\u6703\u518d\u6536\u5230\u6bcf\u65e5\u6295\u7968\u901f\u5831\u3002",
    );
  } else if (command === "\u72c0\u614b") {
    const subscribed = await isLineSubscribed(target);
    await replyLineMessage(
      event.replyToken,
      subscribed
        ? "\u76ee\u524d\u5df2\u8a02\u95b1\u6bcf\u65e5\u6295\u7968\u901f\u5831\u3002"
        : "\u76ee\u524d\u672a\u8a02\u95b1\uff0c\u50b3\u300c\u8a02\u95b1\u300d\u5373\u53ef\u958b\u555f\u3002",
    );
  } else if (command === "\u6230\u6cc1") {
    await replyLineMessage(
      event.replyToken,
      battleText(await todayVoteStatus()),
    );
  } else {
    const nudge = parseNudge(message, command);
    if (nudge) {
      await handleNudge(event, nudge);
      return;
    }
    if (todayClarification.test(command)) {
      await replyLineMessage(
        event.replyToken,
        "你是想問今天吃什麼，還是想看今天的投票結果？",
      );
      return;
    }
    if (dinnerQuestion.test(command)) {
      const status = await todayVoteStatus();
      const { leaders } = safeVoteContext(status, [target, event.replyToken]);
      const suggestion =
        leaders.length === 0
          ? "今天還沒有餐廳領先。你想吃飯、吃麵，還是有別的想法？"
          : status.leaders.length === 1
            ? `照目前的投票，我會先選「${leaders[0]}」（${status.highestVotes}票）。`
            : `目前 ${leaders.join("、")}等店並列第一，各${status.highestVotes}票。你比較想吃哪間？`;
      await replyLineMessage(event.replyToken, suggestion);
      return;
    }
    if (
      !isAiControlRequest(command) &&
      (command.includes("共同") ||
        /(?:投了|選了).*(?:哪|什麼)|(?:哪|什麼).*(?:投票|選擇|餐廳)/.test(
          command,
        ))
    ) {
      await replyLineMessage(
        event.replyToken,
        voteDetailsText(await todayVoteStatus()),
      );
      return;
    }
    const privateValues = [
      target,
      event.source?.userId,
      event.source?.groupId,
      event.source?.roomId,
      event.replyToken,
    ];
    const [identity, voteContext] = await Promise.all([
      optionalChatContext(() => lineIdentity(target)),
      isAiControlRequest(message) || !process.env.GEMINI_API_KEY
        ? null
        : optionalChatContext(async () =>
            safeVoteContext(await todayVoteStatus(), privateValues),
          ),
    ]);
    const reply = await generateAiReply(message, {
      identity,
      voteContext,
      privateValues,
    });
    await replyLineMessage(
      event.replyToken,
      reply || fallbackAiReply(message, identity),
    );
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST")
    return res.status(405).json({ error: "Method not allowed" });
  try {
    const rawBody = await rawRequestBody(req);
    if (!validSignature(rawBody, req.headers["x-line-signature"]))
      return res.status(401).json({ error: "Invalid LINE signature" });
    const payload = JSON.parse(rawBody);
    await Promise.all((payload.events || []).map(handleEvent));
    return res.status(200).json({ ok: true });
  } catch {
    console.error("LINE webhook processing failed");
    return res.status(500).json({ error: "Webhook processing failed" });
  }
}
