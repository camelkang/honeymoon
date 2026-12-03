// 영수증 사진 → 가계부 항목 (Claude가 가게 이름·합계·통화·날짜·분류·품목을 읽음)
// 앱(GitHub Pages)에는 API 키를 둘 수 없어서 Firebase 서버 함수가 대신 호출.
// 짝꿍과 연결된(커플 문서의 멤버인) 사용자만, 하루 사용 횟수 제한.
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { defineSecret } from "firebase-functions/params";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { z } from "zod";

initializeApp();
const db = getFirestore();
const ANTHROPIC_API_KEY = defineSecret("ANTHROPIC_API_KEY");

export const DAILY_LIMIT = 40;                 // 한 사람이 하루에 인식할 수 있는 영수증 수
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;       // 앱이 줄여서 보내지만, 혹시 큰 사진이 오면 거절
const MEDIA_TYPES = ["image/jpeg", "image/png", "image/webp"];
export const CATS = ["flight", "stay", "food", "move", "fun", "shop", "etc"];

export const ReceiptSchema = z.object({
  is_receipt: z.boolean().describe("영수증·결제 내역·티켓 사진이면 true"),
  merchant: z.string().describe("가게·서비스 이름. 영수증에 적힌 대로(현지어), 없으면 빈 문자열"),
  title_ko: z.string().describe("가계부에 쓸 짧은 한국어 제목 (예: '본다이 카페 브런치', '오팔 카드 충전')"),
  total: z.number().describe("실제로 낸 최종 금액(팁·세금 포함, 할인 반영). 모르면 0"),
  currency: z.string().describe("ISO 4217 통화 코드 (AUD, KRW, JPY …). 기호만 있으면 hint_currency와 나라를 보고 판단"),
  date: z.string().describe("결제 날짜 YYYY-MM-DD, 없으면 빈 문자열"),
  category: z.enum(CATS).describe("flight 항공, stay 숙소, food 식비(카페·술 포함), move 교통, fun 관광·체험, shop 쇼핑, etc 기타"),
  payment: z.enum(["card", "cash", "unknown"]),
  items: z.array(z.object({ name: z.string(), amount: z.number() })).describe("주요 품목 최대 8개"),
});

const SYSTEM = `You read photos of receipts for a Korean couple's shared travel ledger.
Return what the receipt actually says; do not guess amounts that are not visible.
"total" is the final amount paid. If the photo is not a receipt or is unreadable, set is_receipt to false and total to 0.`;

export async function readReceiptImage(client, { image, mediaType, hintCurrency, tripDates }) {
  const response = await client.messages.parse({
    model: "claude-opus-5-5",
    max_tokens: 4000,
    output_config: { effort: "low", format: zodOutputFormat(ReceiptSchema) },   // 단순 추출이라 빠르게
    system: SYSTEM,
    messages: [{
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: mediaType, data: image } },
        { type: "text", text: `hint_currency: ${hintCurrency || "unknown"}\ntrip_dates: ${(tripDates || []).join(", ") || "unknown"}` },
      ],
    }],
  });
  if (response.stop_reason === "refusal") throw new HttpsError("failed-precondition", "이 사진은 읽을 수 없어요.");
  if (!response.parsed_output) throw new HttpsError("internal", "영수증을 읽지 못했어요.");
  return response.parsed_output;
}

// 커플 멤버인지 + 오늘 사용 횟수 (트랜잭션으로 하나 올림)
async function checkAccess(uid) {
  const user = (await db.doc(`users/${uid}`).get()).data();
  const coupleId = user && user.coupleId;
  const couple = coupleId ? (await db.doc(`couples/${coupleId}`).get()).data() : null;
  if (!couple || !(couple.members || []).includes(uid)) throw new HttpsError("permission-denied", "짝꿍과 연결한 뒤에 쓸 수 있어요.");
  const day = new Date().toISOString().slice(0, 10);
  const ref = db.doc(`receiptUsage/${uid}`);
  await db.runTransaction(async t => {
    const u = (await t.get(ref)).data() || {};
    const n = u.day === day ? u.count || 0 : 0;
    if (n >= DAILY_LIMIT) throw new HttpsError("resource-exhausted", `오늘은 영수증을 ${DAILY_LIMIT}장까지 읽을 수 있어요.`);
    t.set(ref, { day, count: n + 1, updatedAt: FieldValue.serverTimestamp() });
  });
}

export const readReceipt = onCall(
  { region: "asia-northeast3", secrets: [ANTHROPIC_API_KEY], timeoutSeconds: 120, memory: "512MiB", maxInstances: 5 },
  async request => {
    if (!request.auth) throw new HttpsError("unauthenticated", "로그인하면 영수증 인식을 쓸 수 있어요.");
    const { image, mediaType, hintCurrency, tripDates } = request.data || {};
    if (typeof image !== "string" || !MEDIA_TYPES.includes(mediaType)) throw new HttpsError("invalid-argument", "사진 형식이 맞지 않아요.");
    if (image.length * 0.75 > MAX_IMAGE_BYTES) throw new HttpsError("invalid-argument", "사진이 너무 커요.");
    await checkAccess(request.auth.uid);
    const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY.value() });
    try {
      return await readReceiptImage(client, {
        image, mediaType,
        hintCurrency: typeof hintCurrency === "string" ? hintCurrency.slice(0, 3) : "",
        tripDates: Array.isArray(tripDates) ? tripDates.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 60) : [],
      });
    } catch (e) {
      if (e instanceof HttpsError) throw e;
      if (e instanceof Anthropic.RateLimitError) throw new HttpsError("resource-exhausted", "잠시 후 다시 시도해 주세요.");
      if (e instanceof Anthropic.APIError) { console.error("anthropic", e.status, e.message); throw new HttpsError("unavailable", "영수증 인식 서버에 문제가 있어요."); }
      throw e;
    }
  },
);
