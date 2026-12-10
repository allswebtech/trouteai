// A Gemini `FunctionDeclaration` carries its argument schema in one of two fields:
//   - `parameters`           the OpenAPI-subset `Schema` object (the original field)
//   - `parametersJsonSchema` plain JSON Schema (the newer field; Antigravity CLI sends it)
// The API treats them as mutually exclusive. A translator that read only `parameters` turned a
// `parametersJsonSchema`-only declaration into an empty schema, so the model never saw the
// arguments and filled them wrongly.
//
// When both are present `parameters` wins: it is what these translators always used, so
// existing clients get exactly the same output. `parametersJsonSchema` is returned as it is
// (same reference, never changed): it is standard JSON Schema already, which is what OpenAI
// function `parameters` expect, so `$defs`, `anyOf`, `additionalProperties` and so on survive.
export function geminiFunctionParameters(declaration: unknown): unknown {
  if (!declaration || typeof declaration !== "object") return undefined;
  const { parameters, parametersJsonSchema } = declaration as {
    parameters?: unknown;
    parametersJsonSchema?: unknown;
  };
  return parameters ?? parametersJsonSchema ?? undefined;
}
