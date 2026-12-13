// Anthropic APIへの中継サーバーレス関数。
// APIキーはここ(サーバー側の環境変数)にだけ存在し、ブラウザには一切渡らない。
//
// 無料公開中にAPIクレジットを使い切られないよう、次の2つの上限を設けている(どちらも環境変数で変更可能)。
//   DAILY_CALLS_PER_IP … 1つのIPが1日(日本時間)に呼べる回数。既定300(1ゲームは約15〜80回)
//   DAILY_CALLS_TOTAL  … 全体で1日に呼べる回数。既定4000
// 使用量(回数・トークン)は日ごとにRedisへ記録する(管理画面の「API使用量」で確認できる)。
// Redisに繋がらない場合は、制限も記録も行わずにそのまま中継する(ゲームを止めない)。
import { Redis } from "@upstash/redis";

// ★ 重要:Vercelのサーバーレス関数は、明示的に指定しない限りHobby(無料)プランで
// デフォルト10秒でタイムアウトする。このゲームはプロンプトが大きく、AIの応答に
// 10秒以上かかることが珍しくないため、maxDurationを明示的に伸ばしておく
// (Hobbyプランでは最大60秒まで指定可能)。
export const config = {
  maxDuration: 60,
};

const redis = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL)
  ? new Redis({
      url: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL,
      token: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN,
    })
  : null;

// 日本時間の日付(YYYY-MM-DD)。1日の区切りを日本の0時にそろえる。
function jstDate() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

function clientIp(req) {
  const h = req.headers || {};
  return (h["cf-connecting-ip"] || (h["x-forwarded-for"] || "").split(",")[0] || h["x-real-ip"] || "unknown").trim();
}

function limitNumber(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    res.status(500).json({ error: "ANTHROPIC_API_KEY が設定されていません" });
    return;
  }

  const date = jstDate();
  const ipKey = `usage_ip:${date}:${clientIp(req)}`;
  const totalKey = `usage:${date}`;

  // --- 上限チェック(Redisが使えない時は素通し) ---
  if (redis) {
    try {
      const [ipCalls, totalCalls] = await Promise.all([
        redis.incr(ipKey),
        redis.hget(totalKey, "calls"),
      ]);
      if (ipCalls === 1) await redis.expire(ipKey, 3 * 24 * 3600);
      if (ipCalls > limitNumber("DAILY_CALLS_PER_IP", 300)) {
        res.status(429).json({
          code: "daily_limit",
          message: "本日のプレイ上限に達しました。明日(0時以降)またお試しください。",
        });
        return;
      }
      if (Number(totalCalls || 0) >= limitNumber("DAILY_CALLS_TOTAL", 4000)) {
        res.status(429).json({
          code: "daily_limit",
          message: "本日は多くの方に遊んでいただき、受付を終了しました。明日またお試しください。",
        });
        return;
      }
    } catch (e) {
      // 制限用のRedisが不調でも、ゲーム自体は止めない
    }
  }

  try {
    const upstream = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(req.body),
    });

    const data = await upstream.text();

    // APIクレジット切れ・請求の問題は、プレイヤーに分かりやすい表示にする
    if (!upstream.ok && /credit balance|billing|insufficient/i.test(data)) {
      res.status(503).json({
        code: "service_unavailable",
        message: "現在、混み合っているためお休み中です。しばらくしてからもう一度お試しください。",
      });
      return;
    }

    // 使用量を記録する(失敗しても応答は返す)
    if (redis && upstream.ok) {
      try {
        const u = JSON.parse(data).usage || {};
        const pipe = redis.pipeline();
        pipe.hincrby(totalKey, "calls", 1);
        pipe.hincrby(totalKey, "input", u.input_tokens || 0);
        pipe.hincrby(totalKey, "output", u.output_tokens || 0);
        pipe.hincrby(totalKey, "cacheRead", u.cache_read_input_tokens || 0);
        pipe.hincrby(totalKey, "cacheWrite", u.cache_creation_input_tokens || 0);
        pipe.expire(totalKey, 100 * 24 * 3600);
        await pipe.exec();
      } catch (e) {
        // 記録に失敗しても無視
      }
    }

    res.status(upstream.status);
    res.setHeader("Content-Type", "application/json");
    res.send(data);
  } catch (e) {
    res.status(502).json({ error: `中継サーバーでエラーが発生しました: ${e.message}` });
  }
}
