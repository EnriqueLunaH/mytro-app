// Diagnóstico de errores HTTP de Azure: qué se reconoce y qué no puede salir nunca. Respuestas sintéticas.

import { afterEach, describe, expect, it, vi } from "vitest";
import { describirError, interpretarError, leerError, normalizarParametro, NO_RECONOCIDO, type CausaHttp } from "../../../scripts/error-azure";
import { describirEstructura } from "../../../scripts/estructura-azure";
import { azureSimulado } from "../../../scripts/azure-simulado";
import { configurar, describir, ejecutar, probar } from "../../../scripts/probar-azure";
import { PERFILES_AZURE } from "../ai/azure";
import type { MotorResolutor } from "../types";

const HERRAMIENTAS = ["buscarFacturas", "contrastarPar", "consultarAliasConfirmado", "strands_structured_output"];
const SOLICITUD = "3f2b8c1a-1111-4222-8333-444455556666";
const leer = (error: unknown, estado = 400, cabeceras: Record<string, string> = {}) => interpretarError(estado, new Headers(cabeceras), JSON.stringify({ error }), HERRAMIENTAS);
const MOTORES: MotorResolutor[] = ["strands", "clasico"];

afterEach(() => void vi.restoreAllMocks());

describe("Rutas de parámetros", () => {
  it.each([
    ["tools[0].function.parameters", "tools[0].function.parameters"],
    ["tools.0.function.parameters", "tools[0].function.parameters"],
    ["tools[3].function.name", "tools[3].function.name"],
    ["messages[0].role", "messages[0].role"],
    ["stream_options.include_usage", "stream_options.include_usage"],
    ["response_format", "response_format"],
    ["max_completion_tokens", "max_completion_tokens"],
    ["reasoning_effort", "reasoning_effort"],
    ["temperature", "temperature"],
    ["tool_choice", "tool_choice"],
    ["parallel_tool_calls", "parallel_tool_calls"],
    ["tools[3].function.parameters.properties.decisiones.items", "tools[3].function.parameters.properties.decisiones.items"],
    // Lo desconocido se corta; no se repite.
    ["tools[0].function.parameters.properties.GSO200115MN3", "tools[0].function.parameters.properties.…"],
    ["messages[0].LAURA.role", "messages[0].…"],
    ["messages[987654321].role", "messages.…"],
    ["tools[0", undefined],
    ["tools[0] secreto", "tools.…"],
    ["clave-secreta", undefined],
    ["", undefined],
    ["constructor", undefined],
    [`tools.${"a".repeat(300)}`, undefined],
    [["tools"], undefined],
    [null, undefined],
  ])("%j → %j", (valor, esperado) => expect(normalizarParametro(valor)).toBe(esperado));
});

describe("Clasificación", () => {
  it.each<[string, unknown, CausaHttp, object]>([
    ["caso reproducido", { code: "invalid_function_parameters", param: "tools[0].function.parameters", message: "schema rejected" }, "esquema-herramienta", { codigo: "invalid_function_parameters", parametro: "tools[0].function.parameters", herramienta: "buscarFacturas" }],
    ["unsupported_parameter", { code: "unsupported_parameter", param: "temperature" }, "parametro-no-admitido", { parametro: "temperature" }],
    ["unsupported_value", { code: "unsupported_value", param: "reasoning_effort" }, "valor-no-admitido", { parametro: "reasoning_effort" }],
    ["invalid_json_schema", { code: "invalid_json_schema", param: "response_format" }, "esquema-json", {}],
    ["OperationNotSupported", { code: "OperationNotSupported" }, "operacion-no-admitida", { codigo: "OperationNotSupported" }],
    ["mayúsculas distintas", { code: "operationnotsupported" }, "operacion-no-admitida", { codigo: "OperationNotSupported" }],
    ["DeploymentNotFound", { code: "DeploymentNotFound" }, "despliegue", {}],
    ["content_filter", { code: "content_filter", innererror: { code: "ResponsibleAIPolicyViolation" } }, "filtro", { interno: "ResponsibleAIPolicyViolation" }],
    ["filtro solo en el código interno", { code: "BadRequest", inner_error: { code: "ResponsibleAIPolicyViolation" } }, "filtro", { codigo: "BadRequest" }],
    ["código en details", { code: "BadRequest", details: [{ code: "unsupported_parameter" }], param: "max_tokens" }, "parametro-no-admitido", { interno: "unsupported_parameter" }],
    ["streaming", { code: "unsupported_parameter", param: "stream_options.include_usage" }, "streaming-rechazado", {}],
    ["herramientas", { code: "unsupported_value", param: "tool_choice" }, "herramientas-rechazadas", {}],
    ["herramientas en paralelo", { code: "unsupported_parameter", param: "parallel_tool_calls" }, "herramientas-rechazadas", {}],
    ["invalid_request_error con parámetro", { type: "invalid_request_error", code: null, param: "messages[0].role" }, "peticion-invalida", { tipo: "invalid_request_error", parametro: "messages[0].role" }],
    ["invalid_request_error a secas", { type: "invalid_request_error", message: "bad" }, "http-sin-diagnostico", { tipo: "invalid_request_error" }],
    ["código desconocido", { code: "algo_nuevo", param: "otra_cosa" }, "http-sin-diagnostico", { codigo: NO_RECONOCIDO, parametro: NO_RECONOCIDO }],
    ["código numérico", { code: 400 }, "http-sin-diagnostico", { codigo: "400" }],
    ["sin campos", {}, "http-sin-diagnostico", { cuerpo: "json" }],
  ])("%s", (_, error, causa, resto) => expect(leer(error)).toMatchObject({ estado: 400, causa, ...resto }));

  it("si el parámetro solo aparece en el mensaje, toma el rechazado y no la alternativa", () => {
    expect(leer({ code: "unsupported_parameter", message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." })).toMatchObject({ parametro: "max_tokens", parametroPorMensaje: true });
    expect(leer({ code: "invalid_function_parameters", message: "Invalid schema for function 'contrastarPar': PRIVADO" })).toMatchObject({ causa: "esquema-herramienta", herramienta: "contrastarPar" });
  });

  it("el estado manda en autenticación, cuota y errores del servicio", () => {
    const causas = [401, 403, 404, 429, 500, 503].map((e) => leer({ code: "invalid_request_error" }, e).causa);
    expect(causas).toEqual(["autenticacion", "acceso", "no-encontrado", "cuota", "servicio", "servicio"]);
    expect(leer({ code: "DeploymentNotFound" }, 404).causa).toBe("despliegue");
  });

  it.each([["", "vacio"], ["<html>PRIVADO", "no-json"], ["[]", "json-sin-error"], ['"PRIVADO"', "json-sin-error"], ['{"error":"PRIVADO"}', "json-sin-error"], ['{"code":"BadRequest","message":"PRIVADO"}', "json"]])("cuerpo %j: %s", (texto, cuerpo) => {
    const d = interpretarError(400, new Headers(), texto);
    expect(d).toMatchObject({ cuerpo, causa: "http-sin-diagnostico" });
    expect(describirError(d)).not.toContain("PRIVADO");
  });

  it("no lee un cuerpo sin fin y tolera que se corte", async () => {
    let partes = 0;
    const infinito = new ReadableStream<Uint8Array>({ pull: (c) => (partes++, c.enqueue(new Uint8Array(16_384).fill(97))) });
    expect(await leerError(new Response(infinito, { status: 400 }), [])).toMatchObject({ causa: "http-sin-diagnostico" });
    expect(partes).toBeLessThan(10);
    const roto = new ReadableStream<Uint8Array>({ start: (c) => c.error(new Error("PRIVADO")) });
    expect(await leerError(new Response(roto, { status: 400 }), [])).toMatchObject({ estado: 400, cuerpo: "vacio" });
  });

  it("solo acepta un identificador de solicitud con forma de UUID en una cabecera conocida", () => {
    for (const c of ["apim-request-id", "x-ms-request-id", "x-request-id"]) expect(leer({}, 400, { [c]: SOLICITUD.toUpperCase() }).solicitud).toBe(SOLICITUD);
    expect(leer({}, 400, { "apim-request-id": "GSO200115MN3", "x-request-id": SOLICITUD }).solicitud).toBe(SOLICITUD);
    for (const [c, v] of [["x-otra", SOLICITUD], ["x-request-id", `${SOLICITUD}-GSO200115MN3`], ["x-request-id", "0123456789abcdef0123456789abcdef"]]) expect(leer({}, 400, { [c]: v }).solicitud).toBeUndefined();
  });
});

describe("Privacidad", () => {
  const SENSIBLES = ["GSO200115MN3", "SPEI RECIBIDO LAURA", "sk-0123456789abcdef0123456789abcdef", "recurso-privado.services.ai.azure.com", "6F9619FF-8B86-D011-B42D-00C04FC964FF"];
  const simulada = (motor: MotorResolutor) => configurar([`--motor=${motor}`], {}, () => null);

  it.each(["message", "code", "type", "param", "innererror", "details", "tools-param", "cabeceras"])("un dato sensible en %s no llega al informe ni a la consola", async (campo) => {
    const consola = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    for (const motor of MOTORES)
      for (const dato of SENSIBLES) {
        const error: Record<string, unknown> = { code: "unsupported_parameter", type: "invalid_request_error", param: "temperature", message: "x" };
        if (campo === "message") Object.assign(error, { param: null, message: `Invalid '${dato}' and '${dato.split(" ")[0]}': ${dato}` });
        else if (campo === "innererror") error.innererror = { code: dato, [dato]: dato, innererror: { code: `${dato}!`, message: dato } };
        else if (campo === "details") error.details = [{ code: dato, message: dato, target: dato }];
        else if (campo === "tools-param") error.param = `tools[0].function.parameters.properties.${dato}`;
        else if (campo !== "cabeceras") error[campo] = dato;
        const headers: Record<string, string> = campo === "cabeceras" ? { "apim-request-id": `${dato};`, "x-ms-request-id": `id ${dato}`, "x-ms-region": dato, "x-request-id": `req_${dato}`, "www-authenticate": dato } : {};
        const enviar = vi.fn(async () => Response.json({ error }, { status: 400, headers }));
        const informe = await probar(simulada(motor), enviar);
        const salida = `${JSON.stringify(informe)}\n${describir(informe)}`.toLowerCase();
        for (const parte of [dato, ...dato.split(/[ .]/).filter((p) => p.length > 5 && p !== "services")]) expect(salida).not.toContain(parte.toLowerCase());
        expect(informe.estados).toEqual([400]);
        expect(enviar).toHaveBeenCalledTimes(1);
      }
    for (const espia of consola) expect(espia).not.toHaveBeenCalled();
  });

  it("el informe conserva lo reconocido y una sola llamada", async () => {
    const enviar = vi.fn(async () =>
      Response.json({ error: { code: "invalid_function_parameters", type: "invalid_request_error", param: "tools.1.function.parameters", message: "PRIVADO" } }, { status: 400, headers: { "apim-request-id": SOLICITUD } }),
    );
    const informe = await probar(simulada("strands"), enviar);
    expect(informe).toMatchObject({ clase: "incompatibilidad", consumo: "desconocido", estados: [400] });
    expect(describir(informe)).toContain(
      `Detalle del error: HTTP 400 · código invalid_function_parameters · tipo invalid_request_error · código interno ausente · parámetro tools[1].function.parameters · herramienta contrastarPar · id de solicitud ${SOLICITUD}`,
    );
    expect(enviar).toHaveBeenCalledTimes(1);
  });
});

describe("--diagnostico", () => {
  const correr = async (args: string[]) => {
    const lineas: string[] = [];
    const prohibido = vi.fn();
    vi.stubGlobal("fetch", prohibido);
    const codigo = await ejecutar(["--diagnostico", ...args], { env: { AZURE_AI_API_KEY: "CLAVE-REAL", AZURE_AI_ENDPOINT: "https://recurso-privado.services.ai.azure.com/models" }, leerArchivo: prohibido, red: prohibido, escribir: (t) => void lineas.push(t) });
    vi.unstubAllGlobals();
    expect(prohibido).not.toHaveBeenCalled();
    return { codigo, texto: lineas.join("\n") };
  };

  it("describe la petición de Nano", async () => {
    const { codigo, texto } = await correr(["--perfil=nano"]);
    expect(codigo).toBe(0);
    for (const linea of ["Método y ruta: POST /openai/v1/chat/completions", "Parámetros: model, messages, stream, stream_options, max_completion_tokens, tools", "  max_completion_tokens: 1024", "[0] system: cadena de texto", "[1] user: partes [text]", "[1] contrastarPar (function; campos: name, description, parameters)", '"required":["txnId","eventId"],"additionalProperties":false'])
      expect(texto).toContain(linea);
    expect(texto).not.toMatch(/reasoning_effort|temperature/);
  });

  it.each(PERFILES_AZURE.flatMap((p) => MOTORES.map((m) => [p, m])))("%s con %s no muestra contenido, host ni claves", async (perfil, motor) => {
    const { codigo, texto } = await correr([`--perfil=${perfil}`, `--motor=${motor}`]);
    expect(codigo).toBe(0);
    expect(texto).not.toMatch(/https?:|azure\.com|recurso|despliegue-|clave-|Bearer|authorization|SPEI|AZTECA|LICENCIAS|SOPORTE|5,?800|2026-|Investigas|Eres|TEXTO-PRIVADO|A10[56]/i);
    expect(texto).toContain(perfil === "luna" && motor === "strands" ? '  reasoning_effort: "none"' : "Streaming:");
  });

  it("un parámetro o una palabra de esquema nuevos aparecen sin su valor", async () => {
    const { peticiones, enviar } = azureSimulado("nano");
    await probar(configurar([], {}, () => null), enviar);
    const [p] = peticiones;
    const parameters = { type: "object", properties: { a: { type: "string", enum: ["PRIVADO"], default: "PRIVADO", examples: ["PRIVADO"], $schema: "PRIVADO" } } };
    const texto = describirEstructura({ ...p, cuerpo: { ...p.cuerpo, user: "PRIVADO", tools: [{ function: { name: "t", parameters } } as never] } });
    expect(texto).toContain("  user: [omitido]");
    expect(texto).toContain('"enum":"[omitido]"');
    expect(texto).not.toContain("PRIVADO");
  });
});
