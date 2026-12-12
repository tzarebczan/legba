const browser = tools.browser;
await browser.open({ url: 'http://127.0.0.1:7332/' });
const prices = (await browser.all({ selector: '.price' })).map(Number);
const unit = prices.reduce((sum, price) => sum + price, 0);
const checks = [];
for (const qty of [1, 3, 5]) {
  await browser.fill({ selector: '#qty', value: String(qty) });
  await browser.click({ selector: 'button' });
  const output = await browser.text({ selector: 'output' });
  checks.push({ qty, output, correct: output === 'Total $' + unit * qty });
}
return { unit, checks };
