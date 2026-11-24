/**
 * Desconto da cerimonialista no PDF de orçamento.
 * Banco temporário. O SQLite real só é conferido em leitura.
 */
const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const bcrypt = require("bcryptjs");
const { DatabaseSync } = require("node:sqlite");

const PORT = 3288;
const SENHA = "senha-de-teste-local";
const root = path.join(__dirname, "..");
const realDb = path.join(root, "database", "database.sqlite");
const tmpDb = path.join(os.tmpdir(), "candyli-cerimonialista-" + Date.now() + ".sqlite");
const preview = path.join(os.tmpdir(), "candyli-cerimonialista-pdf-" + Date.now());
let servidor;

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function assinaturaReal() {
  const db = new DatabaseSync(realDb, { readOnly: true });
  const ic = db.prepare("PRAGMA integrity_check").get().integrity_check;
  const rows = db.prepare("SELECT id, payload FROM orcamentos ORDER BY id").all();
  db.close();
  return {
    ic: ic,
    n: rows.length,
    hash: crypto.createHash("sha256").update(rows.map((row) => row.id + ":" + row.payload).join("|")).digest("hex")
  };
}

function pedir(method, urlPath, opcoes) {
  opcoes = opcoes || {};
  return new Promise((resolve, reject) => {
    const data = opcoes.body == null ? null : JSON.stringify(opcoes.body);
    const headers = {};
    if (data) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(data);
    }
    if (opcoes.cookie) headers.Cookie = opcoes.cookie;
    if (opcoes.csrf) headers["X-CSRF-Token"] = opcoes.csrf;
    const req = http.request({ hostname: "127.0.0.1", port: PORT, path: urlPath, method: method, headers: headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, body: opcoes.binario ? buf : buf.toString("utf8"), headers: res.headers });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

function textoPdf(buffer) {
  const cru = buffer.toString("latin1");
  let texto = cru;
  const marcas = cru.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g);
  for (const marca of marcas) {
    try { texto += zlib.inflateSync(Buffer.from(marca[1], "latin1")).toString("latin1"); } catch (e) { /* fluxo sem compressão */ }
  }
  return texto;
}

function subir() {
  return new Promise((resolve, reject) => {
    servidor = spawn(process.execPath, ["server.js"], {
      cwd: root,
      env: Object.assign({}, process.env, { PORT: String(PORT), DATABASE_PATH: tmpDb, COOKIE_SECURE: "0" }),
      stdio: ["ignore", "pipe", "pipe"]
    });
    let saida = "";
    const timer = setTimeout(() => reject(new Error("servidor nao subiu\n" + saida)), 8000);
    const ouvir = (buf) => {
      saida += buf.toString();
      if (saida.indexOf("localhost:" + PORT) !== -1) {
        clearTimeout(timer);
        resolve();
      }
    };
    servidor.stdout.on("data", ouvir);
    servidor.stderr.on("data", ouvir);
  });
}

function derrubar(proc) {
  return new Promise((resolve) => {
    if (!proc || proc.killed) return resolve();
    proc.once("exit", () => resolve());
    proc.kill();
  });
}

async function main() {
  const antes = assinaturaReal();
  assert(antes.ic === "ok" && antes.n >= 1, "banco real");
  fs.rmSync(tmpDb, { force: true });
  fs.mkdirSync(preview, { recursive: true });
  await subir();

  const db = new DatabaseSync(tmpDb);
  db.prepare("INSERT INTO admin_usuarios (usuario, senha_hash) VALUES (?, ?)").run("admin", bcrypt.hashSync(SENHA, 12));
  const orcamento = {
    id: 980501,
    cliente: "Cliente Cerimonial",
    nome_cliente: "Cliente Cerimonial",
    tipo_evento: "Casamento",
    data_evento: "2027-09-26",
    valor_original: 1800,
    valor_final: 2000,
    total: 2000,
    taxa_entrega: 200,
    desconto_cerimonialista: null,
    desconto_degustacao: null,
    desconto_tipo: null,
    desconto_valor: null,
    valor_desconto: 0,
    itens: [
      { nome: "Brigadeiro gourmet", quantidade: 200, unidade: "unidade", preco_unitario: 4.5, preco: 4.5, subtotal: 900 },
      { nome: "Surpresa de avelã", quantidade: 200, unidade: "unidade", preco_unitario: 4.5, preco: 4.5, subtotal: 900 }
    ]
  };
  db.prepare("INSERT INTO orcamentos (id, payload, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    orcamento.id, JSON.stringify(orcamento), "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"
  );
  db.close();

  const login = await pedir("POST", "/api/auth/login", { body: { senha: SENHA } });
  assert(login.status === 200, "login");
  const cookie = String(login.headers["set-cookie"]).split(";")[0];
  const csrf = JSON.parse(login.body).csrfToken;
  const sessao = { cookie: cookie, csrf: csrf };

  const semDesconto = await pedir("GET", "/api/orcamentos/980501/proposta.pdf", Object.assign({ binario: true }, sessao));
  assert(semDesconto.status === 200, "pdf sem desconto " + semDesconto.status);
  const textoZerado = textoPdf(semDesconto.body);
  fs.writeFileSync(path.join(preview, "sem-desconto.pdf"), semDesconto.body);
  assert(textoZerado.indexOf("Valor total") !== -1 && textoZerado.indexOf("antes dos descontos") !== -1, "rotulo valor cheio");
  assert(textoZerado.indexOf("Desconto da cerimonialista") !== -1, "linha cerimonialista");
  assert(textoZerado.indexOf("VALOR FINAL") !== -1 && textoZerado.indexOf("com desconto") !== -1, "rotulo final");
  assert(textoZerado.indexOf("R$ 2000,00") !== -1 || textoZerado.indexOf("R$ 2.000,00") !== -1, "valor cheio sem desconto");
  assert(textoZerado.indexOf("Desconto da cerimonialista: R$ 0,00") !== -1, "cerimonialista zerado");

  const patch = await pedir("PATCH", "/api/orcamentos/980501", Object.assign({
    body: {
      desconto_cerimonialista: 150,
      taxa_entrega: 200,
      valor_original: 1800,
      valor_final: 1850,
      total: 1850
    }
  }, sessao));
  assert(patch.status === 200, "patch " + patch.body);
  const salvo = JSON.parse(patch.body);
  assert(Number(salvo.desconto_cerimonialista) === 150, "campo gravado " + JSON.stringify(salvo.desconto_cerimonialista));

  const mil = await pedir("PATCH", "/api/orcamentos/980501", Object.assign({
    body: {
      desconto_cerimonialista: 1500,
      taxa_entrega: 200
    }
  }, sessao));
  assert(mil.status === 200, "patch mil " + mil.body);
  assert(Number(JSON.parse(mil.body).desconto_cerimonialista) === 1500, "mil com milhar");

  const comDesconto = await pedir("GET", "/api/orcamentos/980501/proposta.pdf", Object.assign({ binario: true }, sessao));
  assert(comDesconto.status === 200, "pdf com desconto");
  const texto = textoPdf(comDesconto.body);
  fs.writeFileSync(path.join(preview, "com-desconto.pdf"), comDesconto.body);
  assert(texto.indexOf("Valor total") !== -1 && texto.indexOf("antes dos descontos") !== -1, "valor cheio no pdf");
  assert(texto.indexOf("Desconto da cerimonialista") !== -1, "rotulo cerimonialista");
  assert(texto.indexOf("R$ 1500,00") !== -1 || texto.indexOf("R$ 1.500,00") !== -1, "valor do desconto");
  assert(texto.indexOf("VALOR FINAL") !== -1 && texto.indexOf("com desconto") !== -1, "final com desconto");
  assert(texto.indexOf("R$ 500,00") !== -1, "final 1800+200-1500");
  assert(texto.indexOf("R$ 2000,00") !== -1 || texto.indexOf("R$ 2.000,00") !== -1, "valor cheio 2000");

  const logic = fs.readFileSync(path.join(root, "js", "orcamentos-logic.js"), "utf8");
  const sandbox = { Math: Math, Number: Number, String: String, parseInt: parseInt, isFinite: isFinite };
  require("vm").runInNewContext(logic, sandbox);
  assert(sandbox.valorMonetarioOrcamentoOpcional("1.500,00") === 1500, "parser milhar");
  assert(sandbox.valorMonetarioOrcamentoOpcional("150,00") === 150, "parser decimal");
  assert(sandbox.calcularValorFinalOrcamento(1800, null, null, null, 150, 200) === 1850, "calculo 150");
  assert(sandbox.calcularValorFinalOrcamento(1800, null, null, null, "1.500,00", 200) === 500, "calculo milhar");

  const depois = assinaturaReal();
  assert(depois.hash === antes.hash && depois.n === antes.n && depois.ic === "ok", "dados reais mudaram");
  console.log(JSON.stringify({ ok: true, preview: preview }));
}

main()
  .catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await derrubar(servidor);
    setTimeout(() => {
      fs.rmSync(tmpDb, { force: true });
      fs.rmSync(tmpDb + "-wal", { force: true });
      fs.rmSync(tmpDb + "-shm", { force: true });
    }, 400);
  });
