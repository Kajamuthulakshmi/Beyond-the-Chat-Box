import { GoogleGenAI } from '@google/genai';
import { env } from '../config/env.js';

async function main() {
  const apiKey = String(env.GEMINI_API_KEY || '').trim();
  if (!apiKey || /^your_/i.test(apiKey) || /<[^>]+>/.test(apiKey)) {
    console.error('GEMINI_API_KEY is missing or still a placeholder in .env.');
    process.exit(1);
  }

  const ai = new GoogleGenAI({ apiKey });
  const pager = await ai.models.list();

  const ids = new Set();
  for await (const model of pager) {
    const actions = model?.supportedActions || model?.supportedGenerationMethods || [];
    if (Array.isArray(actions) && actions.includes('generateContent')) {
      const id = String(model?.name || '').replace(/^models\//, '').trim();
      if (id) ids.add(id);
    }
  }

  const sortedIds = [...ids].sort((a, b) => a.localeCompare(b));
  for (const id of sortedIds) {
    console.log(id);
  }

  const currentModel = String(env.GEMINI_MODEL || '').replace(/^models\//, '').trim();
  const status = sortedIds.includes(currentModel) ? 'FOUND in list' : 'NOT FOUND in list';
  console.log(`\nGEMINI_MODEL=${currentModel}: ${status}`);
}

main().catch((err) => {
  console.error(`Failed to list Gemini models: ${err?.message || 'Unknown error'}`);
  process.exit(1);
});
