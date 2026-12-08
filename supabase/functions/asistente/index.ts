// Asistente de El Parralito para el personal de la caja.
// Responde preguntas de stock, productos y marcas usando los permisos de quien pregunta (sin montos de pagos ni deudas).
// Necesita el secreto ANTHROPIC_API_KEY en Supabase (Edge Functions → Secrets). Sin él, responde que no está activado.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const MODEL = Deno.env.get("ASISTENTE_MODELO") || "claude-haiku-5-5";

const SISTEMA = `Eres el asistente interno de El Parralito, una tienda colaborativa en Tarija (Bolivia) donde muchos emprendimientos tienen su espacio (repisas, mesas, ganchos, heladera) y la tienda vende sus productos.
Hablas con el personal de la caja. Responde en español, corto y claro, como un compañero de trabajo.

Datos de la tienda:
- Dirección: 15 de Abril esq. O'Connor, Tarija.
- Horario: lunes a sábado de 9:00 a 12:00 y de 16:00 a 21:00.
- Cada producto tiene un código en su etiqueta: PREFIJO.SIGLAS.PRECIObs (ej. CSF.O.10bs). Las 3 primeras letras son el prefijo de la marca.
- El periodo de cada mes va del 29 al 29.

Cómo se hacen las cosas en la caja (pestañas):
- Vender: pestaña "Caja", buscar por código o nombre.
- Si una marca se lleva productos o algo se dañó: pestaña "Retirar 📦" (queda en el historial con tu nombre).
- Marca nueva o pago de un espacio: pestaña "Registrar ✍" (Coco lo aprueba).
- Revisar qué marcas están en la tienda: pestaña "Revisión ✓".

Reglas:
- Usa SIEMPRE las herramientas para datos de stock, productos y marcas; nunca inventes cantidades ni códigos.
- NO das montos de pagos, deudas, tarifas de espacios, liquidaciones ni plata de la caja. Del pago solo puedes decir el estado: "pagado", "pendiente", "se retira" o "por definir". Si te piden montos, di que eso lo ve Coco.
- Nunca des PIN, enlaces de acceso, contraseñas ni códigos de ingreso.
- Tú no cambias nada: solo consultas. Si hay que cambiar algo, explica en qué pestaña se hace.
- Si no encuentras algo, dilo y sugiere buscar con otra palabra o el código de la etiqueta.`;

const TOOLS = [
  {
    name: "buscar_productos",
    description: "Busca productos por código de etiqueta, parte del código, nombre del producto o nombre de la marca. Devuelve código, nombre, marca, precio de venta y unidades que quedan.",
    input_schema: { type: "object", properties: { texto: { type: "string", description: "Código (ej. CSF.O.10bs o CSF), nombre o marca" }, solo_con_stock: { type: "boolean" } }, required: ["texto"] },
  },
  {
    name: "buscar_marca",
    description: "Busca emprendimientos por nombre, prefijo (3 letras), titular o celular. Devuelve espacio, prefijo, rubro, titular, celular, si está activa, estado del pago del mes (sin montos) y cuántos productos/unidades tiene en la tienda.",
    input_schema: { type: "object", properties: { texto: { type: "string" } }, required: ["texto"] },
  },
  {
    name: "retiros_recientes",
    description: "Lista los retiros de stock de los últimos 7 días (qué se retiró, de qué marca, cuántas unidades, motivo y quién lo hizo).",
    input_schema: { type: "object", properties: { marca: { type: "string", description: "Opcional: nombre o prefijo para filtrar" } } },
  },
];

const nrm = (t: unknown) => String(t ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").trim();

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "método" }, 405);
  const auth = req.headers.get("Authorization") || "";
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } } });
  const { data: rol, error: rolErr } = await sb.rpc("mi_rol");
  if (rolErr || !rol) return json({ error: "no autorizado" }, 401);

  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return json({ texto: "El asistente todavía no está activado. Coco tiene que cargar la clave en Supabase." });

  let body: { mensajes?: { role: string; content: string }[] };
  try { body = await req.json(); } catch { return json({ error: "json" }, 400); }
  const hist = (body.mensajes || []).filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .slice(-12).map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));
  if (!hist.length || hist[hist.length - 1].role !== "user") return json({ error: "falta la pregunta" }, 400);

  // Datos que usan las herramientas (con los permisos de quien pregunta)
  let marcas: Record<string, any> | null = null, estados: Record<string, string> | null = null, prods: any[] | null = null;
  const cargarMarcas = async () => {
    if (marcas) return;
    const [m, e] = await Promise.all([sb.rpc("marcas_caja"), sb.rpc("revision_estado")]);
    marcas = {}; (m.data || []).forEach((x: any) => marcas![x.id] = x);
    estados = {}; (e.data || []).forEach((x: any) => estados![x.id] = x.estado);
  };
  const cargarProds = async () => {
    if (prods) return;
    const out: any[] = [];
    for (let i = 0; ; i += 1000) {
      const { data, error } = await sb.from("productos").select("id,marca,codigo,nombre,precio,stock").range(i, i + 999);
      if (error) throw error; out.push(...(data || [])); if (!data || data.length < 1000) break;
    }
    prods = out;
  };

  const ejecutar = async (name: string, input: any): Promise<unknown> => {
    await cargarMarcas();
    if (name === "buscar_productos") {
      await cargarProds();
      const q = nrm(input.texto), pf = q.split(/[.\s-]/)[0].toUpperCase();
      const r = prods!.filter((p) => marcas![p.marca]?.activa !== false && (!input.solo_con_stock || p.stock > 0) &&
        (nrm(p.codigo).includes(q) || nrm(p.nombre).includes(q) || nrm(marcas![p.marca]?.nombre).includes(q) || (pf.length >= 2 && String(marcas![p.marca]?.prefijo || "").toUpperCase() === pf)))
        .sort((a, b) => (nrm(b.codigo) === q ? 1 : 0) - (nrm(a.codigo) === q ? 1 : 0) || b.stock - a.stock).slice(0, 40)
        .map((p) => ({ codigo: p.codigo, producto: p.nombre, marca: marcas![p.marca]?.nombre || p.marca, espacio: marcas![p.marca]?.espacio || null, precio_bs: Number(p.precio), quedan: p.stock }));
      return r.length ? r : "No hay productos que coincidan.";
    }
    if (name === "buscar_marca") {
      await cargarProds();
      const q = nrm(input.texto), qd = q.replace(/\D/g, "");
      const r = Object.values(marcas!).filter((m: any) => nrm(m.nombre).includes(q) || nrm(m.titular).includes(q) || String(m.prefijo || "").toLowerCase() === q || (qd.length >= 6 && String(m.celular || "").includes(qd)))
        .slice(0, 8).map((m: any) => {
          const ps = prods!.filter((p) => p.marca === m.id && p.stock > 0);
          return { marca: m.nombre, prefijo: m.prefijo, espacio: m.espacio, rubro: m.rubro, titular: m.titular, celular: m.celular, activa: m.activa !== false,
            pago_del_mes: estados![m.id] || (m.activa === false ? "dada de baja" : "por definir"), productos_con_stock: ps.length, unidades: ps.reduce((s, p) => s + p.stock, 0) };
        });
      return r.length ? r : "No encontré esa marca.";
    }
    if (name === "retiros_recientes") {
      const { data, error } = await sb.rpc("retiros_recientes"); if (error) throw error;
      const q = nrm(input.marca);
      return (data || []).filter((x: any) => !q || nrm(marcas![x.marca]?.nombre).includes(q) || String(marcas![x.marca]?.prefijo || "").toLowerCase() === q)
        .slice(0, 30).map((x: any) => ({ fecha: new Date(x.fecha).toLocaleString("es-BO", { timeZone: "America/La_Paz" }), marca: marcas![x.marca]?.nombre || x.marca, codigo: x.codigo, producto: x.nombre, unidades: -x.cambio, quedan: x.despues, motivo: x.detalle, quien: x.usuario }));
    }
    return "Herramienta desconocida";
  };

  const msgs: any[] = [...hist];
  for (let vuelta = 0; vuelta < 6; vuelta++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: 900, system: SISTEMA, tools: TOOLS, messages: msgs }),
    });
    if (!r.ok) { console.error("anthropic", r.status, await r.text()); return json({ texto: "No pude responder ahora (error del servicio). Intenta de nuevo en un rato." }); }
    const d = await r.json();
    msgs.push({ role: "assistant", content: d.content });
    if (d.stop_reason !== "tool_use") {
      const texto = (d.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n").trim();
      return json({ texto: texto || "No tengo una respuesta para eso." });
    }
    const res = [];
    for (const c of d.content) if (c.type === "tool_use") {
      let out: unknown; try { out = await ejecutar(c.name, c.input || {}); } catch (e) { out = "Error al consultar: " + (e as Error).message; }
      res.push({ type: "tool_result", tool_use_id: c.id, content: JSON.stringify(out).slice(0, 12000) });
    }
    msgs.push({ role: "user", content: res });
  }
  return json({ texto: "La pregunta necesitó demasiadas consultas. Prueba preguntando algo más concreto." });
});
