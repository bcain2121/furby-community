import { importFromV2 } from '../import/v2-importer.js';

const result = importFromV2();
console.log('Furby-Claw 2 import complete.');
console.log(`Run ID: ${result.runId}`);
console.log(`Report: ${result.reportPath}`);
console.log(JSON.stringify(result.summary, null, 2));
