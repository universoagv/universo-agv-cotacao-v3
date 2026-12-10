import puppeteer from "@cloudflare/puppeteer";

const BASE = "https://agv.evex7.com.br";
const LOGIN = "/associacoes/login.faces";
const SIM = "/associacoes/paginas/cotacaoApi/simulacao.faces";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function json(o, status = 200) {
  return new Response(JSON.stringify(o), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS }
  });
}

function cred(env) {
  return {
    login: env.COTACAO_LOGIN || env["env.COTACAO_LOGIN"] || "",
    senha: env.COTACAO_SENHA || env["env.COTACAO_SENHA"] || ""
  };
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (u.pathname === "/api/health") {
      const c = cred(env);
      return json({ ok: true, temLogin: !!c.login, temSenha: !!c.senha, temNavegador: !!env.BROWSER });
    }
    if (u.pathname === "/api/diag") return diag(env);
    if (u.pathname === "/api/cotacao") return cotacao(req, env);
    if (u.pathname === "/api/contratar") return json({ ok: false, mensagem: "Contratacao pelo WhatsApp." });
    return json({ ok: false, error: "not_found" }, 404);
  }
};

async function abrirSessao(env) {
  const c = cred(env);
  if (!c.login || !c.senha) throw new Error("credenciais ausentes");
  if (!env.BROWSER) throw new Error("binding BROWSER ausente");

  const browser = await puppeteer.launch(env.BROWSER);
  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 900 });

  await page.goto(BASE + LOGIN, { waitUntil: "networkidle2", timeout: 45000 });
  await page.type("#identificador", c.login, { delay: 15 });
  await Promise.all([
    page.waitForNavigation({ waitUntil: "networkidle2", timeout: 45000 }).catch(() => {}),
    page.click("button[name='botaoContinuar']")
  ]);

  await page.waitForSelector("#pwd", { timeout: 30000 });
  await page.type("#pwd", c.senha, { delay: 15 });
  await Promise.all([
    page.waitForNavigation({ waitUntil: "networkidle2", timeout: 45000 }).catch(() => {}),
    page.click("button[name='botaoEntrar']")
  ]);

  if (page.url().includes("login")) throw new Error("login recusado");

  await page.goto(BASE + SIM, { waitUntil: "networkidle2", timeout: 45000 });
  await page.evaluate(() => {
    const b = Array.from(document.querySelectorAll("button, a"))
      .find((x) => /nova\s*simula/i.test(x.textContent || ""));
    if (b) b.click();
  });
  await new Promise((r) => setTimeout(r, 4000));

  return { browser, page };
}

async function diag(env) {
  const rel = { passos: [] };
  let s;
  try {
    s = await abrirSessao(env);
    rel.passos.push("login ok", "simulacao aberta");
    rel.campos = await s.page.evaluate(() => {
      const out = [];
      document.querySelectorAll("input, select, textarea").forEach((el) => {
        if (!el.name || el.type === "hidden") return;
        const lab = el.id ? document.querySelector('label[for="' + el.id + '"]') : null;
        out.push({
          name: el.name,
          type: el.type || el.tagName.toLowerCase(),
          label: lab ? lab.textContent.trim().slice(0, 40) : ""
        });
      });
      return out.slice(0, 40);
    });
    rel.texto = await s.page.evaluate(() => (document.body.innerText || "").replace(/\s+/g, " ").slice(0, 800));
  } catch (e) {
    rel.erro = e.message;
  } finally {
    if (s) await s.browser.close().catch(() => {});
  }
  return json(rel);
}

async function cotacao(req, env) {
  let body = {};
  try { body = await req.json(); } catch {}
  const placa = String(body.placa || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 7);
  const cidade = String(body.cidade || "").trim();
  if (placa.length !== 7) return json({ ok: false, mensagem: "Placa invalida." }, 400);

  let planos = [];
  let s;
  try {
    s = await abrirSessao(env);
    await preencher(s.page, "placa", placa);
    await preencher(s.page, "munic", cidade);
    await s.page.evaluate(() => {
      const b = Array.from(document.querySelectorAll("button, a"))
        .find((x) => /continuar/i.test(x.textContent || ""));
      if (b) b.click();
    });
    await new Promise((r) => setTimeout(r, 6000));
    const texto = await s.page.evaluate(() => (document.body.innerText || "").replace(/\s+/g, " "));
    planos = extrairPlanos(texto);
  } catch (e) {
    console.error("cotacao_falhou", e.message);
  } finally {
    if (s) await s.browser.close().catch(() => {});
  }

  if (!planos.length) {
    return json({
      ok: true,
      leadId: crypto.randomUUID(),
      planos: [],
      mensagem: "Sistema de cotacao fora do ar, um especialista vai te chamar no WhatsApp em 5 minutos."
    });
  }
  return json({ ok: true, leadId: crypto.randomUUID(), planos });
}

async function preencher(page, trecho, valor) {
  return page.evaluate((txt, val) => {
    const lab = Array.from(document.querySelectorAll("label"))
      .find((l) => (l.textContent || "").toLowerCase().includes(txt.toLowerCase()));
    if (!lab) return false;
    let campo = lab.getAttribute("for") ? document.getElementById(lab.getAttribute("for")) : null;
    if (!campo) {
      const cont = lab.closest("div, td, span");
      if (cont) campo = cont.querySelector("input:not([type=hidden]), textarea");
    }
    if (!campo) return false;
    campo.focus();
    campo.value = val;
    campo.dispatchEvent(new Event("input", { bubbles: true }));
    campo.dispatchEvent(new Event("change", { bubbles: true }));
    campo.blur();
    return true;
  }, trecho, valor);
}

function extrairPlanos(texto) {
  const out = [];
  const re = /(VE[ÍI]CULO\s+LEVE\s+(B[ÁA]SICO|FLEX|PLENO))[^R]{0,120}?R\$\s*([\d.]+,\d{2})/gi;
  let m;
  while ((m = re.exec(texto))) {
    const nome = m[1].toUpperCase();
    if (out.some((p) => p.nome === nome)) continue;
    out.push({
      id: nome,
      nome,
      valorMensal: Number(m[3].replace(/\./g, "").replace(",", ".")),
      coberturas: []
    });
  }
  return out.slice(0, 3);
}
