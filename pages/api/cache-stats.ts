import type { NextApiRequest, NextApiResponse } from "next";
import { timingSafeEqual } from "crypto";
import { memSnapshot } from "../../cache/memoryCache";
import { isRedisAvailable } from "../../cache/redisClient";

// Counters of the in-process data cache (cache/memoryCache.ts) for the ops checks: how many reads were answered
// from memory, how many went upstream, how many refreshes failed. Same secret as /api/revalidate; read-only.
const secretOk = (given: string, expected: string) => {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "GET") return res.status(405).json({ error: "GET only" });
  const expected = (process.env.REVALIDATE_SECRET || "").trim();
  if (!expected) return res.status(503).json({ error: "disabled" });
  const given = String(req.headers["x-revalidate-secret"] || "");
  if (!secretOk(given, expected)) return res.status(401).json({ error: "unauthorized" });
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).json({ redis: isRedisAvailable(), ...memSnapshot() });
}
