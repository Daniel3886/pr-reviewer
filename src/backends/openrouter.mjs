import { REVIEW_SCHEMA, SYSTEM_PROMPT } from '../prompt.mjs';

// Any model on OpenRouter (GPT, Gemini, Llama, DeepSeek, Mistral, ...).
// Single shot: the model gets the diff plus full contents of changed files,
// but cannot browse the rest of the repo the way the Claude backend can.
export async function reviewWithOpenRouter({ model, prompt, apiKey, baseUrl = 'https://openrouter.ai/api/v1' }) {
  if (!apiKey) {
    throw new Error(
      `Model \`${model}\` runs through OpenRouter, but no OPENROUTER_API_KEY secret is set. ` +
      'A Claude subscription only covers Claude models; other providers need their own key.'
    );
  }

  const body = {
    model,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: prompt },
    ],
    temperature: 0.1,
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'code_review', strict: false, schema: REVIEW_SCHEMA },
    },
  };

  let res = await post(baseUrl, apiKey, body);
  // Some models reject json_schema; retry with plain JSON instructions.
  if (res.status === 400 || res.status === 422) {
    delete body.response_format;
    body.messages[1].content += `\n\nRespond with ONLY a JSON object matching this JSON Schema, no prose:\n${JSON.stringify(REVIEW_SCHEMA)}`;
    res = await post(baseUrl, apiKey, body);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`OpenRouter error ${res.status}: ${data?.error?.message || JSON.stringify(data).slice(0, 500)}`);
  }

  const text = data.choices?.[0]?.message?.content ?? '';
  const review = extractJson(text);
  if (!review || typeof review.summary !== 'string' || !Array.isArray(review.findings)) {
    throw new Error(`Model \`${model}\` did not return a valid review JSON. Got:\n${text.slice(0, 1500)}`);
  }
  return {
    review,
    usage: { costUsd: data.usage?.cost, promptTokens: data.usage?.prompt_tokens, completionTokens: data.usage?.completion_tokens },
  };
}

function post(baseUrl, apiKey, body) {
  return fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'X-Title': 'ai-pr-reviewer',
    },
    body: JSON.stringify(body),
  });
}

export function extractJson(text) {
  const attempts = [text, text.match(/```(?:json)?\s*([\s\S]*?)```/)?.[1], text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)];
  for (const a of attempts) {
    if (!a) continue;
    try { return JSON.parse(a); } catch { /* try next */ }
  }
  return null;
}
