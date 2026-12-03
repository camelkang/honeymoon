// 서버 함수의 요청 모양과 결과 처리 (실제 API는 부르지 않음): node --test
import assert from "node:assert/strict";
import { test } from "node:test";
process.env.GCLOUD_PROJECT ||= "demo-honeymoon";
const { readReceiptImage, ReceiptSchema } = await import("./index.js");

const fake = reply => { const calls = []; return { calls, messages: { parse: async r => { calls.push(r); return reply; } } }; };

test("이미지·통화 힌트·여행 날짜를 Claude에 보내고 읽은 값을 돌려줌", async () => {
  const out = { is_receipt: true, merchant: "Bills", title_ko: "빌즈 브런치", total: 58.4, currency: "AUD", date: "2026-12-11", category: "food", payment: "cash", items: [] };
  const c = fake({ stop_reason: "end_turn", parsed_output: out });
  assert.deepEqual(await readReceiptImage(c, { image: "AAAA", mediaType: "image/jpeg", hintCurrency: "AUD", tripDates: ["2026-12-10"] }), out);
  const r = c.calls[0];
  assert.equal(r.model, "claude-opus-5-5");
  assert.equal(r.messages[0].content[0].source.data, "AAAA");
  assert.match(r.messages[0].content[1].text, /hint_currency: AUD/);
  assert.equal(r.output_config.format.type, "json_schema");
  assert.ok(ReceiptSchema.safeParse(out).success);
});

test("거절·파싱 실패는 사용자에게 보여줄 오류로", async () => {
  await assert.rejects(readReceiptImage(fake({ stop_reason: "refusal", parsed_output: null }), { image: "A", mediaType: "image/jpeg" }), /읽을 수 없어요/);
  await assert.rejects(readReceiptImage(fake({ stop_reason: "end_turn", parsed_output: null }), { image: "A", mediaType: "image/jpeg" }), /읽지 못했어요/);
});
