// Cloudflare Pages Function: POST /api/fill. Stateless: nothing is stored or logged here.
// Needs a Workers AI binding named AI.
const MODEL = '@cf/black-forest-labs/flux-2-klein-4b';
const MAX_BYTES = 500_000;
// The prompt and size are fixed here so callers can't use this as a general image generator
const PROMPT = 'Extend this photograph into the flat grey areas, continuing the existing background ' +
  'naturally. Keep the existing photo unchanged, in the same position and at the same scale. ' +
  'Do not add people, text, borders or frames.';

const reply = (status, body) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function onRequestPost({ request, env }) {
  if (request.headers.get('Origin') !== new URL(request.url).origin) return reply(403, { error: 'wrong origin' });
  if (!env.AI) return reply(503, { error: 'AI binding missing' });
  if (Number(request.headers.get('Content-Length')) > MAX_BYTES) return reply(413, { error: 'too large' });
  const data = await request.arrayBuffer();   // a small JPEG, under 512 × 512
  if (data.byteLength > MAX_BYTES) return reply(413, { error: 'too large' });
  const head = new Uint8Array(data, 0, Math.min(2, data.byteLength));
  if (head[0] !== 0xff || head[1] !== 0xd8) return reply(415, { error: 'not a JPEG' });

  const form = new FormData();
  form.append('input_image_0', new Blob([data], { type: 'image/jpeg' }), 'photo.jpg');
  form.append('prompt', PROMPT);
  form.append('width', '832');    // just under 1 megapixel, the minimum charge
  form.append('height', '1248');
  const body = new Response(form);
  try {
    const out = await env.AI.run(MODEL, {
      multipart: { body: body.body, contentType: body.headers.get('Content-Type') } });
    return reply(200, { image: out.image });
  } catch (err) {
    console.error(err.message);
    return reply(502, { error: 'generation failed' });
  }
}
