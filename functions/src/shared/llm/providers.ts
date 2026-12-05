import {InvalidModelResponse, ModelClient, ModelSelection} from './client';

export type ProviderRequest = (
  url: string, body: unknown, signal: AbortSignal, headers?: Record<string, string>,
) => Promise<unknown>;

export type VertexServing =
  | {location: 'northamerica-northeast1'; requestType: 'dedicated'}
  | {location: 'us'; requestType: 'shared' | 'dedicated'};

export type ResponsesProvider = Exclude<ModelSelection['provider'], 'vertex'>;

function parse(text: string): unknown {
  try { return JSON.parse(text); }
  catch { throw new InvalidModelResponse(); }
}

export function vertexClient(project: string, model: string, request: ProviderRequest, serving: VertexServing): ModelClient {
  const {location, requestType} = serving;
  const host = location === 'us' ? 'aiplatform.us.rep.googleapis.com' : `${location}-aiplatform.googleapis.com`;
  const url = `https://${host}/v1/projects/${project}/locations/${location}/publishers/google/models/${model}:generateContent`;
  return {
    async generateJson({instructions, inputs, schema, maxOutputTokens, signal, onOutputText}) {
      const parts = inputs.map(input => input.type === 'text' ? {text: input.text}
        : {inlineData: {mimeType: 'image/jpeg', data: input.data.toString('base64')}});
      const response = await request(url, {
        systemInstruction: {parts: [{text: instructions}]},
        contents: [{role: 'user', parts}],
        generationConfig: {maxOutputTokens, responseMimeType: 'application/json', responseJsonSchema: schema.definition},
      }, signal, {'X-Vertex-AI-LLM-Request-Type': requestType}) as {
        candidates?: {finishReason?: string; content?: {parts?: {text?: string; thought?: boolean}[]}}[];
      } | null;
      const candidate = response?.candidates?.[0];
      const partsOut = candidate?.content?.parts;
      if (!Array.isArray(partsOut)) throw new InvalidModelResponse();
      const text = partsOut.filter(part => !part?.thought).map(part => part?.text ?? '').join('');
      onOutputText?.(text);
      if (candidate?.finishReason !== 'STOP') throw new InvalidModelResponse();
      return parse(text);
    },
  };
}

export function responsesClient(provider: ResponsesProvider, model: string, request: ProviderRequest): ModelClient {
  const deepSeek = provider === 'deepseek';
  const url = deepSeek ? 'https://api.deepseek.com/responses' : 'https://api.openai.com/v1/responses';
  return {
    async generateJson({instructions, inputs, schema, maxOutputTokens, signal, onOutputText}) {
      const content = inputs.map(input => input.type === 'text' ? {type: 'input_text', text: input.text}
        : {type: 'input_image', image_url: `data:image/jpeg;base64,${input.data.toString('base64')}`, detail: 'high'});
      const response = await request(url, {
        model, input: [{role: 'user', content}], instructions, max_output_tokens: maxOutputTokens,
        ...(deepSeek ? {reasoning: {effort: 'low'}} : {store: false}),
        text: {format: {type: 'json_schema', name: schema.name, schema: schema.definition, ...(deepSeek ? {} : {strict: true})}},
      }, signal) as {
        status?: string; output?: {type: string; content?: {type: string; text?: string}[]}[];
      } | null;
      if (!Array.isArray(response?.output)) throw new InvalidModelResponse();
      const contents = response.output.flatMap(item =>
        item?.type === 'message' && Array.isArray(item.content) ? item.content : []);
      const text = contents.filter(part => part?.type === 'output_text').map(part => part.text).join('');
      onOutputText?.(text);
      if (response.status !== 'completed') throw new InvalidModelResponse();
      return parse(text);
    },
  };
}
