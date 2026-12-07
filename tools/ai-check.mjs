// Connection check for Rafeeq's AI model. Run on the server, with the same settings as the app:
//   npm run ai:check
// It sends four small test requests and reports pass or fail for each, with what to fix.
// Exit code 0 means the model is ready for Rafeeq; 1 means something needs attention.
import { createAi } from '../server/ai.mjs';

const ai = createAi(process.env);
console.log('Rafeeq AI connection check');
console.log(`Settings: ${ai.summary}\n`);
const result = await ai.check();
for (const s of result.steps) {
  console.log(`${s.ok ? 'PASS' : 'FAIL'}  ${s.name}${s.ms ? `  (${s.ms} ms)` : ''}`);
  if (s.note) console.log(`      ${s.note}`);
  if (s.hint) console.log(`      What to do: ${s.hint}`);
}
const skipped = 4 - result.steps.length;
if (skipped > 0) console.log(`SKIP  ${skipped} later step(s), because an earlier step failed`);
console.log(`\n${result.ok ? 'Ready: Rafeeq can use this model.' : 'Not ready: fix the first failed step and run the check again.'}`);
process.exit(result.ok ? 0 : 1);
