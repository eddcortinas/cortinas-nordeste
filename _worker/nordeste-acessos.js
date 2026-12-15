/* =========================================================
   Cortinas Nordeste — servidor de acessos do gerador de orçamento
   Cloudflare Worker + Workers KV (binding com o nome ACESSOS).

   Este código não tem nenhuma senha nem chave:
   - a chave de assinatura é criada pelo próprio serviço e fica guardada no KV;
   - a senha de cada administrador é definida no PRIMEIRO acesso com o login dele.
   Os administradores aparecem para todos os administradores em "Gerenciar acessos".
   Para redefinir a senha de um administrador: apagar a entrada "adm:<login>" no KV
   (Cloudflare → Workers KV → nordeste-acessos) e entrar de novo.
   ========================================================= */

// Administradores (todos podem gerenciar acessos e veem todos os orçamentos)
const ADMINS = ["rachel", "edduardo"];
// Dono/superior: tem acesso de administrador, mas fica OCULTO na lista de acessos
// para os demais administradores (só ele mesmo se vê na lista).
const DONO = "edduardo";
const ORIGENS = [
  "https://cortinasnordeste.com.br",
  "https://www.cortinasnordeste.com.br",
  "http://cortinasnordeste.com.br",
  "https://eddcortinas.com.br",
  "https://eddcortinas.github.io",
];
const VALIDADE_ACESSO = 30 * 24 * 60 * 60 * 1000; // 30 dias
const ITERACOES = 100000;
const SENHA_MINIMA_ADM = 8;
// Status possíveis de um orçamento salvo (os mesmos do gerador)
const STATUS_ORC = ["Orçamento", "Aprovado", "Em produção", "Pronto", "Instalado", "Perdido"];

const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const deB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const novoSal = () => hex(crypto.getRandomValues(new Uint8Array(16)));

function iguais(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function hashSenha(senha, salHex) {
  const chave = await crypto.subtle.importKey("raw", enc.encode(senha), "PBKDF2", false, ["deriveBits"]);
  const sal = Uint8Array.from(salHex.match(/../g).map((h) => parseInt(h, 16)));
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: sal, iterations: ITERACOES }, chave, 256);
  return hex(bits);
}

// Chave de assinatura: criada uma vez e guardada no KV (ninguém precisa conhecê-la)
async function chaveAssinatura(env) {
  let chave = await env.ACESSOS.get("cfg:chave");
  if (!chave) {
    chave = b64url(crypto.getRandomValues(new Uint8Array(32)));
    await env.ACESSOS.put("cfg:chave", chave);
  }
  return chave;
}

async function hmac(env, texto) {
  const chave = await crypto.subtle.importKey("raw", enc.encode(await chaveAssinatura(env)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", chave, enc.encode(texto)));
}

async function criarAcesso(env, usuario, adm) {
  const corpo = b64url(enc.encode(JSON.stringify({ u: usuario, adm, exp: Date.now() + VALIDADE_ACESSO })));
  return `${corpo}.${await hmac(env, corpo)}`;
}

// Confere a assinatura, a validade e se a pessoa continua liberada (bloqueio vale na hora)
async function lerAcesso(req, env) {
  const m = (req.headers.get("Authorization") || "").match(/^Bearer (.+)\.(.+)$/);
  if (!m) return null;
  if (!iguais(await hmac(env, m[1]), m[2])) return null;
  let dados;
  try { dados = JSON.parse(new TextDecoder().decode(deB64url(m[1]))); } catch (e) { return null; }
  if (!dados.exp || dados.exp < Date.now()) return null;
  if (dados.adm) return ADMINS.includes(dados.u) && (await env.ACESSOS.get(`adm:${dados.u}`)) ? dados : null;
  const u = await env.ACESSOS.get(`u:${dados.u}`, "json");
  return u && u.ativo ? dados : null;
}

function cors(req) {
  const origem = req.headers.get("Origin") || "";
  const liberada = ORIGENS.includes(origem) || /^http:\/\/localhost(:\d+)?$/.test(origem);
  return {
    "Access-Control-Allow-Origin": liberada ? origem : ORIGENS[0],
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

async function listarUsuarios(env, viewer) {
  const lista = await env.ACESSOS.list({ prefix: "u:" });
  const usuarios = [];
  for (const k of lista.keys) {
    const u = await env.ACESSOS.get(k.name, "json");
    if (u) usuarios.push({ email: k.name.slice(2), ativo: !!u.ativo });
  }
  usuarios.sort((a, b) => a.email.localeCompare(b.email));
  const adms = [];
  for (const login of ADMINS) {
    // O dono só aparece para ele mesmo; os demais administradores não o veem
    if (login === DONO && viewer !== DONO) continue;
    adms.push({ email: login, ativo: true, adm: true, configurado: !!(await env.ACESSOS.get(`adm:${login}`)) });
  }
  return [...adms, ...usuarios];
}

// ---------- Orçamentos salvos ----------
// Cada orçamento: valor = dados completos (JSON); metadata = resumo para a lista
// (dono, numero, tipo, cliente, bairro, total, status, arquivado, atualizado).
// Assim a lista e o próximo número saem com UMA leitura (list), sem abrir cada um.
/* Conta a pagar ou a receber do Financeiro: mesmos campos e limites do js/fin-dados.js (limparConta) */
const RE_ID_CONTA = /^[A-Za-z0-9_-]{1,40}$/;
const RE_DIA = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
function contaValida(c) {
  if (!c || !RE_ID_CONTA.test(String(c.id || ""))) return null;
  const tipo = c.tipo === "receber" ? "receber" : "pagar";
  const valor = Math.round((Number(c.valor) || 0) * 100) / 100;
  const venc = RE_DIA.test(c.venc || "") ? c.venc : "";
  if (!(valor > 0 && valor < 1e9) || !venc) return null;
  const pago = !!c.pago;
  const texto = (v, n) => String(v || "").replace(/\s+/g, " ").trim().slice(0, n);
  return {
    id: c.id, tipo, descricao: texto(c.descricao, 80) || (tipo === "pagar" ? "Conta a pagar" : "Conta a receber"),
    categoria: texto(c.categoria, 40), valor, venc, pago, pagoEm: pago && RE_DIA.test(c.pagoEm || "") ? c.pagoEm : pago ? venc : "",
    forma: texto(c.forma, 30), obs: texto(c.obs, 200), origem: c.origem === "ofx" ? "ofx" : "",
    ofxId: /^[a-z0-9]{1,20}$/.test(c.ofxId || "") ? c.ofxId : "", banco: texto(c.banco, 40),
    criado: texto(c.criado, 30) || new Date().toISOString(), por: texto(c.por, 80),
  };
}
const chaveOrc = (id) => `o:${id}`;
const limitar = (v, n) => String(v || "").slice(0, n);

/* ---------- Numeração por mês, separada para orçamento e pedido (igual ao gerador) ----------
   Orçamento: ORC 12/26-001, ORC 12/26-002...  Pedido: PED 12/26-001...  Todo mês recomeça do 001.
   O mês é o da data do documento. Os antigos (1, 2, 3...) continuam até "Reorganizar numeração". */
const PREFIXO = { "Orçamento": "ORC", "Pedido": "PED" };
const RE_NUMERO = /^(ORC|PED) (\d{2})\/(\d{2})-(\d+)$/;
const RE_DATA = /^\d{4}-\d{2}-\d{2}$/;
const tipoValido = (t) => (t === "Pedido" ? "Pedido" : "Orçamento");
// Sem data: hoje no horário de Fortaleza (UTC-3)
const dataValida = (d) => (RE_DATA.test(String(d || "")) ? String(d) : new Date(Date.now() - 3 * 36e5).toISOString().slice(0, 10));
function baseNumero(tipo, data) {
  const d = dataValida(data);
  return `${PREFIXO[tipoValido(tipo)]} ${d.slice(5, 7)}/${d.slice(2, 4)}-`;
}
const baseDe = (numero) => { const m = RE_NUMERO.exec(String(numero || "")); return m ? `${m[1]} ${m[2]}/${m[3]}-` : ""; };
const sequencia = (n) => { const m = RE_NUMERO.exec(String(n || "")); return m ? parseInt(m[4], 10) : 0; };
async function todasAsChaves(env) {
  const chaves = [];
  let cursor;
  do {
    const lista = await env.ACESSOS.list({ prefix: "o:", cursor });
    chaves.push(...lista.keys);
    cursor = lista.list_complete ? null : lista.cursor;
  } while (cursor);
  return chaves;
}
/* Contador do mês e do tipo (chave "cfg:seq:ORC 12/26-"). A lista do KV pode levar até 1 minuto para
   mostrar um documento que acabou de ser salvo; o contador aparece na hora, então dois salvos em
   seguida não ganham o mesmo número. */
const chaveContador = (base) => `cfg:seq:${base}`;
const lerContador = async (env, base) => parseInt(await env.ACESSOS.get(chaveContador(base)), 10) || 0;
async function proximoNumeroOrc(env, tipo, data, ignorarId = "") {
  const base = baseNumero(tipo, data);
  let maior = await lerContador(env, base);
  for (const k of await todasAsChaves(env)) {
    const n = (k.metadata || {}).numero;
    if (k.name !== `o:${ignorarId}` && String(n || "").startsWith(base)) maior = Math.max(maior, sequencia(n));
  }
  return base + String(maior + 1).padStart(3, "0");
}
async function anotarNumero(env, numero) {
  const base = baseDe(numero);
  if (base && sequencia(numero) > await lerContador(env, base)) await env.ACESSOS.put(chaveContador(base), String(sequencia(numero)));
}

export default {
  async fetch(req, env) {
    const h = cors(req);
    const json = (dados, status = 200) => new Response(JSON.stringify(dados), { status, headers: { ...h, "Content-Type": "application/json" } });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });

    const rota = new URL(req.url).pathname.replace(/\/+$/, "") || "/";
    const corpo = req.method === "POST" ? await req.json().catch(() => ({})) : {};

    try {
      // Situação do serviço (sem dados sensíveis): a administradora já definiu a senha?
      if (rota === "/status" && req.method === "GET") {
        const adms = {};
        for (const login of ADMINS) adms[login] = !!(await env.ACESSOS.get(`adm:${login}`));
        return json({ servico: "nordeste-acessos", configurado: Object.values(adms).some(Boolean), administradores: adms });
      }

      // Entrar
      if (rota === "/login" && req.method === "POST") {
        const usuario = String(corpo.usuario || "").trim().toLowerCase();
        const senha = String(corpo.senha || "");
        if (!usuario || !senha) return json({ erro: "Informe login e senha." }, 400);
        if (ADMINS.includes(usuario)) {
          const adm = await env.ACESSOS.get(`adm:${usuario}`, "json");
          // Primeiro acesso: a senha digitada passa a ser a senha da administradora
          if (!adm) {
            if (senha.length < SENHA_MINIMA_ADM) return json({ erro: `Primeiro acesso: escolha uma senha com pelo menos ${SENHA_MINIMA_ADM} caracteres.` }, 400);
            const sal = novoSal();
            await env.ACESSOS.put(`adm:${usuario}`, JSON.stringify({ sal, hash: await hashSenha(senha, sal) }));
            return json({ acesso: await criarAcesso(env, usuario, true), adm: true, primeiroAcesso: true });
          }
          if (iguais(await hashSenha(senha, adm.sal), adm.hash)) return json({ acesso: await criarAcesso(env, usuario, true), adm: true });
          return json({ erro: "Login ou senha incorretos." }, 401);
        }
        const u = await env.ACESSOS.get(`u:${usuario}`, "json");
        if (!u || !iguais(await hashSenha(senha, u.sal), u.hash)) return json({ erro: "Login ou senha incorretos." }, 401);
        if (!u.ativo) return json({ erro: "Seu acesso está bloqueado. Fale com o administrador." }, 403);
        return json({ acesso: await criarAcesso(env, usuario, false), adm: false });
      }

      const quem = await lerAcesso(req, env);
      if (!quem) return json({ erro: "Entre novamente." }, 401);

      // Quem está entrando (confere acesso salvo no aparelho)
      if (rota === "/eu" && req.method === "GET") return json({ usuario: quem.u, adm: !!quem.adm });

      // ----- Orçamentos (todo mundo que entra; cada um vê os seus, o administrador vê todos) -----
      if (rota === "/proximo-numero" && req.method === "GET") {
        // ?tipo=Pedido&data=2026-12-15 -> "PED 12/26-004" (ignorar=<id>: não conta o próprio documento)
        const p = new URL(req.url).searchParams;
        return json({ ok: true, numero: await proximoNumeroOrc(env, p.get("tipo"), p.get("data"), p.get("ignorar") || "") });
      }

      if (rota === "/orcamentos" && req.method === "GET") {
        const orcamentos = [];
        let cursor;
        do {
          const lista = await env.ACESSOS.list({ prefix: "o:", cursor });
          for (const k of lista.keys) {
            const md = k.metadata || {};
            if (!quem.adm && md.dono !== quem.u) continue;
            orcamentos.push({
              id: k.name.slice(2), numero: md.numero, tipo: md.tipo || "Orçamento",
              cliente: md.cliente || "", bairro: md.bairro || "", total: md.total || 0,
              status: md.status || "Orçamento", arquivado: !!md.arquivado, dono: md.dono, atualizado: md.atualizado,
              data: md.data || "",
            });
          }
          cursor = lista.list_complete ? null : lista.cursor;
        } while (cursor);
        orcamentos.sort((a, b) => String(b.atualizado || "").localeCompare(String(a.atualizado || "")));
        return json({ ok: true, orcamentos });
      }

      if (rota === "/orcamentos" && req.method === "POST") {
        const dados = corpo.dados;
        const resumo = corpo.resumo || {};
        if (!dados || typeof dados !== "object") return json({ erro: "Nada para salvar." }, 400);
        let id = String(corpo.id || "").trim();
        let md = null;
        if (id) {
          const atual = await env.ACESSOS.getWithMetadata(chaveOrc(id));
          if (atual.value === null) id = ""; // sumiu do servidor: salva como novo
          else {
            md = atual.metadata || {};
            if (!quem.adm && md.dono !== quem.u) return json({ erro: "Sem permissão." }, 403);
          }
        }
        if (!id) { id = crypto.randomUUID(); md = { dono: quem.u, status: "Orçamento", arquivado: false }; }
        // Número: o que veio (ORC 12/26-003 ou um antigo, como 57); sem número, o próximo do mês e do tipo.
        // Documento novo com número automático já usado (ou que o contador do mês já passou): pega o seguinte
        let numero = limitar(String(resumo.numero || "").trim(), 20) || String(md.numero || "");
        if (!md.numero && RE_NUMERO.test(numero)) {
          const usados = (await todasAsChaves(env)).map((k) => (k.metadata || {}).numero);
          if (usados.includes(numero) || sequencia(numero) <= await lerContador(env, baseDe(numero))) numero = "";
        }
        if (!numero) numero = await proximoNumeroOrc(env, resumo.tipo, resumo.data, id);
        await anotarNumero(env, numero);
        if (dados.campos) dados.campos.numero = numero;
        const metadata = {
          dono: md.dono || quem.u,
          numero: String(numero),
          tipo: resumo.tipo === "Pedido" ? "Pedido" : "Orçamento",
          cliente: limitar(resumo.cliente, 120),
          bairro: limitar(resumo.bairro, 80),
          total: Number(resumo.total) || 0,
          status: STATUS_ORC.includes(md.status) ? md.status : "Orçamento",
          arquivado: !!md.arquivado,
          atualizado: new Date().toISOString(),
          data: RE_DATA.test(String(resumo.data || "")) ? resumo.data : md.data || "",
        };
        await env.ACESSOS.put(chaveOrc(id), JSON.stringify(dados), { metadata });
        return json({ ok: true, id, numero: String(numero) });
      }

      if (rota === "/orcamentos/status" && req.method === "POST") {
        const atual = await env.ACESSOS.getWithMetadata(chaveOrc(String(corpo.id || "").trim()));
        if (atual.value === null) return json({ erro: "Orçamento não encontrado." }, 404);
        const md = atual.metadata || {};
        if (!quem.adm && md.dono !== quem.u) return json({ erro: "Sem permissão." }, 403);
        if (!STATUS_ORC.includes(corpo.status)) return json({ erro: "Status inválido." }, 400);
        md.status = corpo.status;
        await env.ACESSOS.put(chaveOrc(String(corpo.id).trim()), atual.value, { metadata: md });
        return json({ ok: true });
      }

      if (rota === "/orcamentos/arquivar" && req.method === "POST") {
        const atual = await env.ACESSOS.getWithMetadata(chaveOrc(String(corpo.id || "").trim()));
        if (atual.value === null) return json({ erro: "Orçamento não encontrado." }, 404);
        const md = atual.metadata || {};
        if (!quem.adm && md.dono !== quem.u) return json({ erro: "Sem permissão." }, 403);
        md.arquivado = !!corpo.arquivado;
        await env.ACESSOS.put(chaveOrc(String(corpo.id).trim()), atual.value, { metadata: md });
        return json({ ok: true });
      }

      const umOrc = rota.match(/^\/orcamentos\/([^/]+)$/);
      if (umOrc && req.method === "GET") {
        const atual = await env.ACESSOS.getWithMetadata(chaveOrc(umOrc[1]), "json");
        if (atual.value === null) return json({ erro: "Orçamento não encontrado." }, 404);
        const md = atual.metadata || {};
        if (!quem.adm && md.dono !== quem.u) return json({ erro: "Sem permissão." }, 403);
        return json({ ok: true, dados: atual.value });
      }

      // Daqui para baixo: só a administradora
      if (!quem.adm) return json({ erro: "Só o administrador pode fazer isso." }, 403);

      /* ---------- Financeiro: contas a pagar e a receber (igual ao gerador da EDD) ----------
         Uma lista só, na chave "fin:contas": { contas: [...], versao }. O gerador manda só o que mudou
         ({ salvar: [conta...], apagar: [id...] }) e o servidor junta com o que já está guardado. */
      if (rota === "/financeiro" && req.method === "GET") {
        const atual = (await env.ACESSOS.get("fin:contas", "json")) || {};
        return json({ ok: true, contas: Array.isArray(atual.contas) ? atual.contas : [], versao: atual.versao || 0 });
      }
      if (rota === "/financeiro" && req.method === "POST") {
        const salvar = Array.isArray(corpo.salvar) ? corpo.salvar.map(contaValida).filter(Boolean) : [];
        const apagar = Array.isArray(corpo.apagar) ? corpo.apagar.map(String).filter((id) => RE_ID_CONTA.test(id)) : [];
        if (salvar.length > 500 || apagar.length > 500) return json({ erro: "Muitas contas de uma vez. Importe um período menor." }, 400);
        const atual = (await env.ACESSOS.get("fin:contas", "json")) || {};
        const mudou = new Set([...salvar.map((c) => c.id), ...apagar]);
        const contas = (Array.isArray(atual.contas) ? atual.contas : []).filter((c) => !mudou.has(c.id))
          .concat(salvar.map((c) => ({ ...c, por: c.por || quem.u })));
        if (contas.length > 20000) return json({ erro: "Limite de contas atingido." }, 400);
        const versao = (Number(atual.versao) || 0) + 1;
        await env.ACESSOS.put("fin:contas", JSON.stringify({ contas, versao }));
        return json({ ok: true, versao });
      }

      /* Reorganiza a numeração dos ORÇAMENTOS salvos (arquivados também), por mês da data do documento
         e em ordem de data (ORC 12/26-001, 002...). Pedidos ficam com o número que já têm: tipo Pedido ou
         orçamento já aprovado (Aprovado, Em produção, Pronto, Instalado); os números deles são pulados.
         { aplicar: false } só mostra como ficaria; { aplicar: true } grava. */
      if (rota === "/orcamentos/renumerar" && req.method === "POST") {
        const docs = [];
        for (const k of await todasAsChaves(env)) {
          const { value, metadata } = await env.ACESSOS.getWithMetadata(k.name, "json");
          if (!value) continue;
          const m = metadata || {};
          const c = value.campos || {};
          const data = RE_DATA.test(String(c.data || "")) ? c.data : (m.data || String(m.atualizado || "").slice(0, 10));
          docs.push({ chave: k.name, value, m, tipo: tipoValido(m.tipo || c.tipo), data: dataValida(data), antigo: String(m.numero || "") });
        }
        const ordemAntiga = (n) => sequencia(n) || parseInt(n, 10) || 0;
        docs.sort((a, b) => a.data.localeCompare(b.data) || ordemAntiga(a.antigo) - ordemAntiga(b.antigo) || String(a.m.atualizado).localeCompare(String(b.m.atualizado)));
        const ehPedido = (d) => d.tipo === "Pedido" || ["Aprovado", "Em produção", "Pronto", "Instalado"].includes(d.m.status);
        const ocupados = new Set(docs.filter(ehPedido).map((d) => d.antigo));
        const contagem = {};
        for (const d of docs) {
          if (ehPedido(d)) { d.novo = d.antigo; continue; }
          const base = baseNumero(d.tipo, d.data);
          do {
            contagem[base] = (contagem[base] || 0) + 1;
            d.novo = base + String(contagem[base]).padStart(3, "0");
          } while (ocupados.has(d.novo));
        }
        const mudancas = docs.filter((d) => d.novo !== d.antigo || d.m.data !== d.data);
        if (corpo.aplicar) {
          for (const d of mudancas) {
            d.value.campos = { ...(d.value.campos || {}), numero: d.novo };
            await env.ACESSOS.put(d.chave, JSON.stringify(d.value), { metadata: { ...d.m, numero: d.novo, tipo: d.tipo, data: d.data } });
          }
          const maiores = {};
          for (const d of docs) { const b = baseDe(d.novo); if (b) maiores[b] = Math.max(maiores[b] || 0, sequencia(d.novo)); }
          for (const [b, n] of Object.entries(maiores)) await env.ACESSOS.put(chaveContador(b), String(n));
        }
        return json({
          ok: true, total: docs.length, pedidos: docs.filter(ehPedido).length, aplicado: !!corpo.aplicar,
          mudancas: mudancas.filter((d) => d.novo !== d.antigo).map((d) => ({ id: d.chave.slice(2), tipo: d.tipo, cliente: d.m.cliente || "", data: d.data, de: d.antigo, para: d.novo })),
        });
      }

      if (rota === "/usuarios" && req.method === "GET") return json({ usuarios: await listarUsuarios(env, quem.u) });

      if (rota === "/usuarios" && req.method === "POST") {
        const email = String(corpo.email || "").trim().toLowerCase();
        const senha = String(corpo.senha || "");
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ erro: "Digite um e-mail válido." }, 400);
        if (senha.length < 6) return json({ erro: "A senha precisa ter pelo menos 6 caracteres." }, 400);
        if (ADMINS.includes(email)) return json({ erro: "Esse login é de um administrador." }, 400);
        const antes = await env.ACESSOS.get(`u:${email}`, "json");
        const sal = novoSal();
        await env.ACESSOS.put(`u:${email}`, JSON.stringify({ sal, hash: await hashSenha(senha, sal), ativo: true }));
        return json({ ok: true, atualizado: !!antes });
      }

      if (rota === "/usuarios/status" && req.method === "POST") {
        const email = String(corpo.email || "").trim().toLowerCase();
        const u = await env.ACESSOS.get(`u:${email}`, "json");
        if (!u) return json({ erro: "Usuário não encontrado." }, 404);
        u.ativo = !!corpo.ativo;
        await env.ACESSOS.put(`u:${email}`, JSON.stringify(u));
        return json({ ok: true });
      }

      if (rota === "/usuarios/remover" && req.method === "POST") {
        const email = String(corpo.email || "").trim().toLowerCase();
        await env.ACESSOS.delete(`u:${email}`);
        return json({ ok: true });
      }

      return json({ erro: "Rota não encontrada." }, 404);
    } catch (e) {
      return json({ erro: "Erro no servidor. Tente de novo." }, 500);
    }
  },
};
