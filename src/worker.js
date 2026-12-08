// Worker do site: serve os arquivos estáticos (dist) e o contador de visitas.
// POST /api/visitas  { p: "/caminho/", nova: true, r: "site.de.origem", u: "utm_source" }  -> soma uma visita
// GET  /api/visitas  (com senha)                                                          -> últimos 90 dias
// POST /api/jogo  { e: "abriu|jogou|instalou|fase|cena|nivel", de: "convite" }            -> soma um evento do jogo (anônimo)
// GET  /api/jogo  (com senha)                                                             -> eventos dos últimos 90 dias
// POST /api/audio  (formulário de e-mail das páginas dos áudios; campo "audio" = nome do áudio)  -> guarda o pedido e vai para a página do áudio
// GET  /api/audio  (com senha)                                                            -> e-mails e contagens do áudio
// POST /api/audio-evento  "ouviu:nome-do-audio" | "download:nome-do-audio"                  -> soma um evento do áudio (anônimo)
// /visitas/ e /admin/ (com senha)                                                         -> painel de visitas e editor do blog
const FUSO = "America/Sao_Paulo";
const hoje = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: FUSO }); // AAAA-MM-DD
const ROBO = /bot|crawl|spider|slurp|preview|lighthouse|headless/i;

// ---------- senha do painel (Basic Auth; a senha fica no segredo VISITAS_SENHA) ----------
async function hash(s) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}
async function autorizado(req, env) {
  if (!env.VISITAS_SENHA) return true; // sem senha cadastrada, o painel fica aberto
  const h = req.headers.get("Authorization") || "";
  if (!h.startsWith("Basic ")) return false;
  let dec;
  try { dec = new TextDecoder().decode(Uint8Array.from(atob(h.slice(6)), (c) => c.charCodeAt(0))); } catch { return false; }
  const senha = dec.slice(dec.indexOf(":") + 1);
  const [a, b] = await Promise.all([hash(senha), hash(env.VISITAS_SENHA)]);
  let dif = 0;
  for (let i = 0; i < a.length; i++) dif |= a[i] ^ b[i];
  return dif === 0;
}
const pedirSenha = () =>
  new Response("Digite a senha para ver as visitas.", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="Visitas do site", charset="UTF-8"', "Cache-Control": "no-store" },
  });

// ---------- origem da visita ----------
const ORIGENS = [
  [/instagram\.com|^ig\./, "instagram"],
  [/facebook\.com|fb\.com|fb\.me|^m\.me$/, "facebook"],
  [/(^|\.)google\./, "google"],
  [/bing\.com/, "bing"],
  [/youtube\.com|youtu\.be/, "youtube"],
  [/tiktok\.com/, "tiktok"],
  [/whatsapp\.com|^wa\.me$/, "whatsapp"],
  [/(^|\.)t\.co$|twitter\.com|(^|\.)x\.com$/, "x (twitter)"],
  [/linktr\.ee/, "linktree"],
  [/duckduckgo|yahoo|ecosia/, "outros buscadores"],
];
function origem(r, u) {
  u = String(u || "").toLowerCase().replace(/[^a-z0-9._ -]/g, "").slice(0, 40);
  if (u) return u; // quem usa ?utm_source=... escolhe o nome
  r = String(r || "").toLowerCase().replace(/^www\./, "").slice(0, 80);
  if (!r) return "direto";
  for (const [re, nome] of ORIGENS) if (re.test(r)) return nome;
  return r;
}

// ---------- contagem ----------
async function registrar(req, env) {
  if (ROBO.test(req.headers.get("user-agent") || "")) return new Response(null, { status: 204 });
  let corpo = {};
  try { corpo = await req.json(); } catch {}
  const pagina = String(corpo.p || "/").slice(0, 200).replace(/[?#].*$/, "") || "/";
  if (pagina.startsWith("/admin") || pagina.startsWith("/visitas")) return new Response(null, { status: 204 });
  const dia = hoje();
  if (corpo.clique === "whatsapp") {
    await env.visitas.batch([
      env.visitas.prepare(
        "INSERT INTO cliques (dia, pagina, cli) VALUES (?1, ?2, 1) ON CONFLICT(dia, pagina) DO UPDATE SET cli = cli + 1",
      ).bind(dia, pagina),
      env.visitas.prepare(
        "INSERT INTO cliques_origem (dia, origem, cli) VALUES (?1, ?2, 1) ON CONFLICT(dia, origem) DO UPDATE SET cli = cli + 1",
      ).bind(dia, origem(corpo.r, corpo.u)),
    ]);
    return new Response(null, { status: 204 });
  }
  const lote = [
    env.visitas.prepare(
      "INSERT INTO dias (dia, vis, pes) VALUES (?1, 1, ?2) ON CONFLICT(dia) DO UPDATE SET vis = vis + 1, pes = pes + ?2",
    ).bind(dia, corpo.nova ? 1 : 0),
    env.visitas.prepare(
      "INSERT INTO paginas (dia, pagina, vis) VALUES (?1, ?2, 1) ON CONFLICT(dia, pagina) DO UPDATE SET vis = vis + 1",
    ).bind(dia, pagina),
  ];
  if (corpo.nova) {
    lote.push(
      env.visitas.prepare(
        "INSERT INTO origens (dia, origem, pes) VALUES (?1, ?2, 1) ON CONFLICT(dia, origem) DO UPDATE SET pes = pes + 1",
      ).bind(dia, origem(corpo.r, corpo.u)),
    );
  }
  await env.visitas.batch(lote);
  return new Response(null, { status: 204 });
}

// ---------- jogo Mente Renovada: contagem anônima de abriu / jogou / instalou, por convite ----------
// Não guarda IP, nome nem aparelho: só somas por dia. "de" é o nome que o dono colocou no link do convite (?de=maria).
const EVENTOS_JOGO = new Set(["abriu", "jogou", "instalou", "fase", "cena", "nivel"]);
let tabelaJogo = false;
async function garantirTabelaJogo(env) {
  if (tabelaJogo) return;
  await env.visitas.prepare(
    "CREATE TABLE IF NOT EXISTS jogo (dia TEXT NOT NULL, de TEXT NOT NULL, evento TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (dia, de, evento))",
  ).run();
  tabelaJogo = true;
}
async function registrarJogo(req, env) {
  if (ROBO.test(req.headers.get("user-agent") || "")) return new Response(null, { status: 204 });
  let corpo = {};
  try { corpo = JSON.parse((await req.text()).slice(0, 500)); } catch {}
  const evento = String(corpo.e || "");
  if (!EVENTOS_JOGO.has(evento)) return new Response(null, { status: 400 });
  const de = String(corpo.de || "").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 24) || "direto";
  await garantirTabelaJogo(env);
  await env.visitas.prepare(
    "INSERT INTO jogo (dia, de, evento, n) VALUES (?1, ?2, ?3, 1) ON CONFLICT(dia, de, evento) DO UPDATE SET n = n + 1",
  ).bind(hoje(), de, evento).run();
  return new Response(null, { status: 204 });
}
async function listarJogo(env) {
  await garantirTabelaJogo(env);
  const inicio = hoje(new Date(Date.now() - 89 * 864e5));
  const r = await env.visitas.prepare("SELECT dia, de, evento, n FROM jogo WHERE dia >= ?1").bind(inicio).all();
  return Response.json(r.results, { headers: { "Cache-Control": "private, no-store" } });
}

// ---------- áudios gratuitos: cadastro por e-mail e contagem de quem ouviu e baixou ----------
// Para incluir outro áudio: acrescente aqui o endereço da página liberada (e o mesmo nome em build.mjs).
const AUDIOS = { "auto-hipnose": "/auto-hipnose/obrigado/", "insonia": "/insonia/obrigado/" };
const AUDIO_PADRAO = "auto-hipnose"; // pedidos e eventos antigos, sem nome de áudio, são deste
const EVENTOS_AUDIO = new Set(["ouviu", "download"]);
const EMAIL_OK = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
let tabelasAudio = false;
async function garantirTabelasAudio(env) {
  if (tabelasAudio) return;
  await env.visitas.batch([
    env.visitas.prepare(
      "CREATE TABLE IF NOT EXISTS audio_pedidos (email TEXT PRIMARY KEY, nome TEXT NOT NULL, dia TEXT NOT NULL, criado TEXT NOT NULL, ultimo TEXT NOT NULL, pedidos INTEGER NOT NULL DEFAULT 1)",
    ),
    env.visitas.prepare(
      "CREATE TABLE IF NOT EXISTS audio_eventos (dia TEXT NOT NULL, evento TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (dia, evento))",
    ),
    env.visitas.prepare(
      "CREATE TABLE IF NOT EXISTS audio_pedidos_por_audio (email TEXT NOT NULL, audio TEXT NOT NULL, dia TEXT NOT NULL, criado TEXT NOT NULL, ultimo TEXT NOT NULL, pedidos INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (email, audio))",
    ),
  ]);
  tabelasAudio = true;
}
async function pedirAudio(req, env) {
  let f = null;
  try { f = await req.formData(); } catch {}
  const pedido = String((f && f.get("audio")) || AUDIO_PADRAO);
  const slug = Object.hasOwn(AUDIOS, pedido) ? pedido : AUDIO_PADRAO;
  const ir = (rota) => Response.redirect(new URL(rota, req.url).href, 303);
  if (!f) return ir("/" + slug + "/");
  if (f.get("botcheck")) return ir("/"); // campo escondido preenchido: é robô
  const nome = String(f.get("nome") || "").trim().slice(0, 80);
  const email = String(f.get("email") || "").trim().toLowerCase().slice(0, 120);
  if (!EMAIL_OK.test(email)) return ir("/" + slug + "/"); // nome é opcional; a autorização vem do aviso ao lado do botão
  try {
    await garantirTabelasAudio(env);
    const agora = new Date().toISOString();
    const dia = hoje();
    await env.visitas.batch([
      env.visitas.prepare(
        "INSERT INTO audio_pedidos (email, nome, dia, criado, ultimo, pedidos) VALUES (?1, ?2, ?3, ?4, ?4, 1) ON CONFLICT(email) DO UPDATE SET pedidos = pedidos + 1, ultimo = ?4",
      ).bind(email, nome, dia, agora),
      env.visitas.prepare(
        "INSERT INTO audio_pedidos_por_audio (email, audio, dia, criado, ultimo, pedidos) VALUES (?1, ?2, ?3, ?4, ?4, 1) ON CONFLICT(email, audio) DO UPDATE SET pedidos = pedidos + 1, ultimo = ?4",
      ).bind(email, slug, dia, agora),
    ]);
  } catch (e) { console.error("audio_pedidos", e); } // se falhar, a pessoa ainda recebe o áudio
  return ir(AUDIOS[slug]);
}
async function registrarAudio(req, env) {
  if (ROBO.test(req.headers.get("user-agent") || "")) return new Response(null, { status: 204 });
  const [tipo, resto] = (await req.text()).slice(0, 40).trim().split(":");
  const slug = resto || AUDIO_PADRAO;
  if (!EVENTOS_AUDIO.has(tipo) || !Object.hasOwn(AUDIOS, slug)) return new Response(null, { status: 400 });
  await garantirTabelasAudio(env);
  await env.visitas.prepare(
    "INSERT INTO audio_eventos (dia, evento, n) VALUES (?1, ?2, 1) ON CONFLICT(dia, evento) DO UPDATE SET n = n + 1",
  ).bind(hoje(), tipo + ":" + slug).run();
  return new Response(null, { status: 204 });
}
async function listarAudio(env) {
  await garantirTabelasAudio(env);
  const inicio = hoje(new Date(Date.now() - 89 * 864e5));
  const [p, pa, e] = await env.visitas.batch([
    env.visitas.prepare("SELECT nome, email, dia, criado, ultimo, pedidos FROM audio_pedidos ORDER BY criado DESC LIMIT 5000"),
    env.visitas.prepare("SELECT email, audio, dia, criado, ultimo, pedidos FROM audio_pedidos_por_audio ORDER BY criado DESC LIMIT 10000"),
    env.visitas.prepare("SELECT dia, evento, n FROM audio_eventos WHERE dia >= ?1").bind(inicio),
  ]);
  return Response.json({ pedidos: p.results, pedidos_audio: pa.results, eventos: e.results }, { headers: { "Cache-Control": "private, no-store" } });
}

async function listar(env) {
  const dias = [];
  for (let i = 89; i >= 0; i--) dias.push(hoje(new Date(Date.now() - i * 864e5)));
  const inicio = dias[0];
  const [d, p, o, c, co] = await env.visitas.batch([
    env.visitas.prepare("SELECT dia, vis, pes FROM dias WHERE dia >= ?1").bind(inicio),
    env.visitas.prepare("SELECT dia, pagina, vis FROM paginas WHERE dia >= ?1").bind(inicio),
    env.visitas.prepare("SELECT dia, origem, pes FROM origens WHERE dia >= ?1").bind(inicio),
    env.visitas.prepare("SELECT dia, pagina, cli FROM cliques WHERE dia >= ?1").bind(inicio),
    env.visitas.prepare("SELECT dia, origem, cli FROM cliques_origem WHERE dia >= ?1").bind(inicio),
  ]);
  const porDia = {};
  const novo = () => ({ vis: 0, pes: 0, pag: {}, ori: {}, cli: {}, cor: {} });
  for (const x of d.results) porDia[x.dia] = { ...novo(), vis: x.vis, pes: x.pes };
  for (const x of p.results) (porDia[x.dia] ||= novo()).pag[x.pagina] = x.vis;
  for (const x of o.results) (porDia[x.dia] ||= novo()).ori[x.origem] = x.pes;
  for (const x of c.results) (porDia[x.dia] ||= novo()).cli[x.pagina] = x.cli;
  for (const x of co.results) (porDia[x.dia] ||= novo()).cor[x.origem] = x.cli;
  return Response.json(
    dias.map((dia) => ({ dia, ...(porDia[dia] || novo()) })),
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/api/visitas") {
      if (req.method === "POST") return registrar(req, env);
      if (req.method === "GET") return (await autorizado(req, env)) ? listar(env) : pedirSenha();
      return new Response(null, { status: 405 });
    }
    if (url.pathname === "/api/jogo") {
      if (req.method === "POST") return registrarJogo(req, env);
      if (req.method === "GET") return (await autorizado(req, env)) ? listarJogo(env) : pedirSenha();
      return new Response(null, { status: 405 });
    }
    if (url.pathname === "/api/audio") {
      if (req.method === "POST") return pedirAudio(req, env);
      if (req.method === "GET") {
        // lista de e-mails é dado pessoal: só aparece com a senha do painel cadastrada
        if (!env.VISITAS_SENHA) return new Response("Cadastre a senha do painel (VISITAS_SENHA) para ver os e-mails.", { status: 403 });
        return (await autorizado(req, env)) ? listarAudio(env) : pedirSenha();
      }
      return new Response(null, { status: 405 });
    }
    if (url.pathname === "/api/audio-evento") {
      if (req.method === "POST") return registrarAudio(req, env);
      return new Response(null, { status: 405 });
    }
    const protegido = /^\/(visitas|admin)(\/|$)/.test(url.pathname); // painel de visitas e editor do blog
    if (protegido) {
      if (!(await autorizado(req, env))) return pedirSenha();
      const r = await env.ASSETS.fetch(req);
      const h = new Headers(r.headers);
      h.set("Cache-Control", "private, no-store");
      return new Response(r.body, { status: r.status, headers: h });
    }
    return env.ASSETS.fetch(req);
  },
};
