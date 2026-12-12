const browser = tools.browser;
await browser.open({ url: 'http://127.0.0.1:7332/' });
const unit = (await browser.all({ selector: '.price' })).map(Number).reduce((a, b) => a + b, 0);
await browser.fill({ selector: '#qty', value: '3' });
const decision = await tools.workflow.checkpoint({ label: 'Calculate the total for three sets?' });
if (decision !== 'yes') return { skipped: true };
await browser.click({ selector: 'button' });
const output = await browser.text({ selector: 'output' });
return { unit, output, correct: output === 'Total $' + unit * 3 };
