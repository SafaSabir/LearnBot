// Runs on Netlify's servers, NOT in the visitor's browser.
// The Gemini API key lives here as a secret environment variable (GEMINI_API_KEY).
//
// If Google says a model is busy, this function tries the next model, then goes round once more,
// so parents rarely see "high demand". Optional: set GEMINI_MODELS in Netlify (comma separated)
// to change the order without touching this file.

const MODELS = (process.env.GEMINI_MODELS || 'gemini-3.6-flash,gemini-3.5-flash,gemini-3.5-flash-lite')
  .split(',').map(s => s.trim()).filter(Boolean);
const BUDGET_MS = 9000; // Netlify's default function limit is 10 seconds
const BUSY_MSG = 'The AI service is very busy right now. Please try again in a minute.';
const DOWN_MSG = 'The chatbot is not available right now. Please tell the school office.';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const reply = (statusCode, obj) => ({ statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
const isBusy = (status, err) =>
  [429, 500, 502, 503, 504].includes(status) ||
  (err && (err.status === 'UNAVAILABLE' || /high demand|overloaded|unavailable|try again|took too long/i.test(err.message || '')));

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method Not Allowed' };

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.error('GEMINI_API_KEY is missing. Add it in Netlify > Site configuration > Environment variables.');
    return reply(500, { error: DOWN_MSG });
  }

  let systemPrompt, messages;
  try {
    ({ systemPrompt, messages } = JSON.parse(event.body || '{}'));
  } catch (e) {
    return reply(400, { error: 'Bad request.' });
  }

  // Keep requests small so nobody can run up the bill with huge inputs.
  const contents = (messages || []).slice(-12).map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: String(m.content || '').slice(0, 4000) }]
  }));
  if (!contents.length) return reply(400, { error: 'Bad request.' });
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: String(systemPrompt || '').slice(0, 6000) }] },
    contents
  });

  const start = Date.now();
  const left = () => BUDGET_MS - (Date.now() - start);
  let lastErr = null;

  outer:
  for (let round = 0; round < 2; round++) {
    for (const model of MODELS) {
      if (left() < 1500) break outer;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), left() - 300);
      try {
        const response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey }, body, signal: ctrl.signal }
        );
        clearTimeout(timer);
        const data = await response.json().catch(() => ({}));

        if (response.ok && !data.error) {
          const parts = data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
          const text = parts ? parts.map(p => p.text || '').join('\n').trim() : '';
          return reply(200, { reply: text || "Sorry, I didn't understand that." });
        }

        lastErr = data.error || { message: 'Gemini API error (HTTP ' + response.status + ')' };
        console.error(`Gemini ${model} failed:`, response.status, lastErr.message);
        if (!isBusy(response.status, lastErr)) return reply(500, { error: DOWN_MSG }); // wrong key, bad request, etc.
      } catch (e) {
        clearTimeout(timer);
        lastErr = { message: e.name === 'AbortError' ? 'The AI took too long to answer.' : e.message };
        console.error(`Gemini ${model} error:`, lastErr.message);
      }
    }
    if (round === 0 && left() > 2500) await sleep(800);
  }

  return reply(503, { error: BUSY_MSG });
};
