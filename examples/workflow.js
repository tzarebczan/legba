const b = tools.browser;
const url = 'http://127.0.0.1:7332/';
await b.open({ url });
const unit = (await b.all({ selector: '.price' })).map(Number).reduce((a, b) => a + b, 0);
const qty = await tools.workflow.checkpoint({ label: 'Enter a quantity from 1 to 5' });
if (!['1', '2', '3', '4', '5'].includes(qty)) return { skipped: true };
// A process worker provides a fresh page on resume.
await b.open({ url });
await b.fill({ selector: '#qty', value: qty });
await b.click({ selector: 'button' });
const output = await b.text({ selector: 'output' });
return { unit, output, correct: output === 'Total $' + unit * Number(qty) };
