import { authorizeCron, pushLineText, redis } from "./_daily.js";

const MARKER = "whattoeat:message:hello-test:2026-12-16";
const EXPIRES = Date.parse("2026-12-16T08:00:00Z");
const MARKER_TTL = 604800;

export default async function handler(req, res) {
  if (req.method !== "POST")
    return res.status(405).json({ error: "Method not allowed" });
  if (!authorizeCron(req))
    return res.status(401).json({ error: "Unauthorized" });
  if (Date.now() >= EXPIRES)
    return res.status(410).json({ error: "Test window closed" });

  try {
    const targets = [...new Set(
      (await redis("SMEMBERS", "whattoeat:lineSubscribers")) || [],
    )].filter((target) => typeof target === "string" && target.length > 0);
    if (!targets.length) return res.status(200).json({ sent: 0, failed: 0 });

    const acquired = await redis("SET", MARKER, "started", "NX", "EX", MARKER_TTL);
    if (acquired !== "OK") {
      const record = await redis("GET", MARKER);
      const match = /^complete:(\d+):(\d+)$/.exec(String(record));
      if (!match) return res.status(409).json({ error: "Already attempted; no retry" });
      return res.status(Number(match[2]) ? 502 : 200).json({
        sent: Number(match[1]), failed: Number(match[2]), skipped: true,
      });
    }

    const outcomes = await Promise.allSettled(
      targets.map((target) => pushLineText("你好 測試", [target])),
    );
    const sent = outcomes.filter((outcome) => outcome.status === "fulfilled").length;
    const failed = outcomes.length - sent;
    // Keep the lock after errors too: never resend to recipients with unknown status.
    await redis("SET", MARKER, `complete:${sent}:${failed}`, "XX", "EX", MARKER_TTL);
    return res.status(failed ? 502 : 200).json({ sent, failed });
  } catch {
    console.error("One-time LINE test failed");
    return res.status(500).json({ error: "One-time LINE test failed; do not retry" });
  }
}
