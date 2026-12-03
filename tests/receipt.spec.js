import { test, expect, open, tab, savedPlan } from "./fixtures.js";

// 서버 함수(functions/index.js)를 가짜로: Firebase 호출 함수 규약 { data } → { result } / { error }
const FN = "**/asia-northeast3-*.cloudfunctions.net/readReceipt";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFTGMSgwqCQBHxz/BXvYsrAAAAABJRU5ErkJggg==", "base64");
const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "content-type": "application/json" };
async function mockFn(page, reply) {
  const sent = [];
  await page.route(FN, async r => {
    if (r.request().method() === "OPTIONS") return r.fulfill({ status: 204, headers: cors });
    sent.push(r.request().postDataJSON().data);
    const [status, body] = reply(sent.length);
    return r.fulfill({ status, headers: cors, body: JSON.stringify(body) });
  });
  return sent;
}
const RECEIPT = { is_receipt: true, merchant: "Bills Bondi", title_ko: "빌즈 본다이 브런치", total: 58.4, currency: "AUD", date: "2026-12-11",
  category: "food", payment: "cash", items: [{ name: "Ricotta hotcakes", amount: 29.2 }] };

test("영수증 사진을 올리면 금액·제목·분류·날짜·결제를 채움", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-12T12:00:00"));
  await open(page);
  await tab(page, "plan");
  await page.fill("#startDate", "2026-12-10");
  await tab(page, "ledger");
  const sent = await mockFn(page, () => [200, { result: RECEIPT }]);

  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.click('#pane-ledger [data-act="addReceipt"]')]);
  await expect(page.locator("#expDlg")).toBeVisible();
  await chooser.setFiles({ name: "r.png", mimeType: "image/png", buffer: PNG });
  await expect(page.locator("#expReceiptHint")).toContainText("영수증에서 읽었어요");
  await expect(page.locator("#expForm [name=amount]")).toHaveValue("58.4");
  await expect(page.locator("#expForm [name=title]")).toHaveValue("빌즈 본다이 브런치");
  await expect(page.locator("#expForm [name=cat]")).toHaveValue("food");
  await expect(page.locator("#expForm [name=day]")).toHaveValue("1");   // 12/11 = Day 2
  await expect(page.locator("#expForm [name=pay][value=cash]")).toBeChecked();
  expect(sent[0].hintCurrency).toBe("AUD");
  expect(sent[0].mediaType).toBe("image/jpeg");
  expect(sent[0].tripDates[0]).toBe("2026-12-10");
  expect(sent[0].image.length).toBeGreaterThan(50);

  await page.click("#expForm button[type=submit]");
  const e = (await savedPlan(page)).expenses[0];
  expect([e.title, e.amount, e.cat, e.day, e.pay]).toEqual(["빌즈 본다이 브런치", 58.4, "food", 1, "cash"]);
});

test("다른 통화 영수증은 현지 통화로 바꾸고, 원화 영수증은 원화로", async ({ page }) => {
  await open(page);
  await tab(page, "ledger");
  await mockFn(page, n => [200, { result: n === 1 ? { ...RECEIPT, currency: "USD", total: 10, date: "" }
    : { ...RECEIPT, currency: "KRW", total: 1200000, date: "", category: "flight", payment: "card", title_ko: "대한항공" } }]);
  await page.click('#pane-ledger [data-act="addExp"] >> nth=0');
  await page.setInputFiles("#expReceiptFile", { name: "r.png", mimeType: "image/png", buffer: PNG });
  // 가짜 환율 API는 어떤 통화든 1 = 905원 → USD 10 = AUD 10
  await expect(page.locator("#expReceiptHint")).toContainText("AUD로 바꿨어요");
  await expect(page.locator("#expForm [name=amount]")).toHaveValue("10");
  await expect(page.locator("#expCur")).toHaveText("AUD");

  await page.setInputFiles("#expReceiptFile", { name: "r.png", mimeType: "image/png", buffer: PNG });
  await expect(page.locator("#expForm [name=amount]")).toHaveValue("1200000");
  await expect(page.locator("#expCur")).toHaveText("KRW");
  await expect(page.locator("#expForm [name=cat]")).toHaveValue("flight");
});

test("로그인 안 했거나 영수증이 아니면 안내만 하고 직접 입력", async ({ page }) => {
  await open(page);
  await tab(page, "ledger");
  await mockFn(page, n => n === 1 ? [401, { error: { status: "UNAUTHENTICATED", message: "로그인하면 영수증 인식을 쓸 수 있어요." } }]
    : [200, { result: { ...RECEIPT, is_receipt: false, total: 0 } }]);
  await page.click('#pane-ledger [data-act="addExp"] >> nth=0');
  await page.setInputFiles("#expReceiptFile", { name: "r.png", mimeType: "image/png", buffer: PNG });
  await expect(page.locator("#expReceiptHint")).toHaveText("로그인하면 영수증 인식을 쓸 수 있어요.");
  await expect(page.locator("#expReceipt")).not.toHaveClass(/busy/);
  await page.setInputFiles("#expReceiptFile", { name: "r.png", mimeType: "image/png", buffer: PNG });
  await expect(page.locator("#expReceiptHint")).toContainText("금액을 찾지 못했어요");
  await expect(page.locator("#expForm [name=amount]")).toHaveValue("");
});
