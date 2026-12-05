import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import sharp from 'sharp';
import {readOrderSlipTasks, requireSlipAdmin, submitOrderSlipTask} from '../../lib/slips/handlers.js';
import {decodePhoto, normalizePhoto} from '../../lib/slips/photo.js';
import {interpret} from '../../lib/slips/model.js';
import {createProvider, slipModel} from '../../lib/slips/providers.js';
import {vertexClient, responsesClient} from '../../lib/shared/llm/providers.js';
import {taskQueue, bucketStorage} from '../../lib/slips/infrastructure.js';
import {validatePreview} from '../../lib/slips/preview.js';
import {catalog, id, preview, productId, provider, unknown} from './fixtures.mjs';
import {loadSlipCatalog, saveSlipCatalog} from '../../scripts/slip-catalog.mjs';

const deadline = () => AbortSignal.timeout(5000);

test('local slip catalog retains the last valid snapshot and isolates fixture runs', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'slip-catalog-test-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const path = join(directory, 'products.json');
  assert.match((await loadSlipCatalog({path})).warning, /missing.*Using synthetic products/);
  const products = [{id, name: 'Pork', chineseName: '燒豬'}];
  const snapshot = await saveSlipCatalog([{...products[0], priceCents: 999}], path);
  assert.deepEqual(await loadSlipCatalog({path}), {
    source: 'production', products, capturedAt: snapshot.capturedAt, warning: null,
  });
  assert.deepEqual(await loadSlipCatalog({path, fixture: true}), {
    source: 'synthetic', products: catalog, capturedAt: null, warning: null,
  });
  await assert.rejects(saveSlipCatalog([...products, ...products], path), /Invalid slip catalog product/);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), snapshot);
  await writeFile(path, '{invalid');
  assert.match((await loadSlipCatalog({path})).warning, /could not be loaded.*Using synthetic products/);
});

test('slip callables require a strict Boolean Admin claim from Google before using dependencies', async () => {
  for (const handler of [submitOrderSlipTask,readOrderSlipTasks]) {
    await assert.rejects(async () => handler.run({data:{}}), {code:'unauthenticated'});
    for (const token of [
      {staff:true,firebase:{sign_in_provider:'google.com'}},
      {admin:'true',firebase:{sign_in_provider:'google.com'}},
      {admin:true,firebase:{sign_in_provider:'password'}},
    ]) {
      await assert.rejects(async () => handler.run({auth:{uid:'admin',token},data:{}}), {code:'permission-denied'});
    }
  }
  assert.equal(requireSlipAdmin({uid:'admin',token:{admin:true,firebase:{sign_in_provider:'google.com'}}}), 'admin');
});

test('JPEG validation bounds input and strips metadata during resize', async () => {
  const jpeg=await sharp({create:{width:2500,height:100,channels:3,background:'white'}}).jpeg().withMetadata({orientation:6}).toBuffer();
  const normalized=await normalizePhoto(decodePhoto(jpeg.toString('base64')));
  const metadata=await sharp(normalized).metadata();
  assert.equal(metadata.height,2400);
  assert.equal(metadata.orientation,undefined);
  assert.throws(() => decodePhoto('////'), {code:'invalid-argument'});
  assert.throws(() => decodePhoto(Buffer.alloc(4*1024*1024+1,255).toString('base64')), {code:'invalid-argument'});
  await assert.rejects(normalizePhoto(Buffer.from([255,216,0])), {code:'invalid-argument'});
});

test('preview carries independent evidence and confidence and copies PAY exactly', () => {
  const raw=preview();
  raw.prefill.depositReceivedCents=unknown();
  raw.prefill.items.push(structuredClone(raw.prefill.items[0]));
  const result=validatePreview(raw,catalog);
  assert.equal(result.prefill.items.length,3);
  assert.equal(result.prefill.items[1].quantity.confidence,'unknown');
  assert.equal(result.prefill.pickup.year.value,null);
  assert.equal(result.prefill.pickup.meridiem.value,null);
  assert.equal(result.prefill.contactPhoneNumber.value,'+14165550100');
  assert.deepEqual(result.prefill.depositReceivedCents,result.paperAmounts.payCents);
});

test('rejects invalid evidence, confidence, product IDs, quantities, dates and CAD cents', () => {
  for (const mutate of [
    p=>p.sources.push(p.sources[0]),
    p=>p.prefill.items[0].productId.sourceLineIds=['invented'],
    p=>p.prefill.items[0].productId.value=id,
    p=>p.prefill.items[0].quantity.value=100,
    p=>p.prefill.items[0].quantity.confidence='unknown',
    p=>p.prefill.pickup.month.value=2,
    p=>p.paperAmounts.payCents.value=20.50,
    p=>p.paperAmounts.payCents.value=-1,
  ]) {
    const raw=preview();
    mutate(raw);
    if (raw.prefill.pickup.month.value===2) raw.prefill.pickup.day.value=31;
    assert.throws(()=>validatePreview(raw,catalog),/Invalid slip preview/);
  }
});

test('reviews only a validated transcript and validates product IDs and citations against the supplied inputs', async () => {
  const loadCatalog = async () => catalog;
  const raw = preview();
  const invalidTranscript = provider({...raw, sources: [raw.sources[0], raw.sources[0]]});
  await assert.rejects(interpret(invalidTranscript, Buffer.alloc(0),
    async () => assert.fail('Catalog loaded for an invalid transcript'), deadline()), /Invalid slip preview/);
  await assert.rejects(interpret(provider(), Buffer.alloc(0), async () => [], deadline()), /Invalid slip preview/);
  const fixture = provider(raw);
  for (const sourceCorrections of [
    [{id: 'invented', text: '2 × Roast Pork 12 lb'}],
    [raw.sources[0], raw.sources[0]],
  ]) {
    await assert.rejects(interpret({
      ...fixture,
      async review() { return {...await fixture.review(), sourceCorrections}; },
    }, Buffer.alloc(0), loadCatalog, deadline()), /Invalid slip preview/);
  }
  raw.prefill.items[0].productId.sourceLineIds = ['invented'];
  await assert.rejects(interpret(provider(raw), Buffer.alloc(0), loadCatalog, deadline()), /Invalid slip preview/);
});

for (const {name, serving, host, provider, modelName} of [
  {name:'Montréal Vertex', serving:{location:'northamerica-northeast1',requestType:'dedicated'}, host:'northamerica-northeast1-aiplatform.googleapis.com'},
  {name:'US Vertex', serving:{location:'us',requestType:'shared'}, host:'aiplatform.us.rep.googleapis.com'},
  {name:'OpenAI', provider:'openai', modelName:'gpt-5.4-mini'},
  {name:'DeepSeek', provider:'deepseek', modelName:'deepseek-flash'},
]) {
  test(`${name} transcribes the photo and reviews the transcript with the active catalog`, async () => {
    const requests = [];
    const events = [];
    const {sources, prefill, paperAmounts} = preview();
    sources[0].text = '60 LB';
    sources[1].text = 'Roast Chicken × [unclear]';
    prefill.items[0].quantity = {value: 1, confidence: 'low', sourceLineIds: [sources[0].id]};
    const missedCount = {id: 'seventy', text: 'X 7U L13 (uncertain)'};
    sources.push(missedCount);
    const sourceCorrections = [{id: missedCount.id, text: '2 × 70 LB (2 circled)'}];
    const recoveredQuantity = {value: 2, confidence: 'high', sourceLineIds: [missedCount.id]};
    prefill.items.push({
      productId: {value: id, confidence: 'high', sourceLineIds: [missedCount.id]},
      quantity: recoveredQuantity,
    });
    const activeCatalog = [{...catalog[0], name: '60lb'}, catalog[1], {id, name: '70LB', chineseName: null}];
    const request = async (url, body, signal, headers) => {
      requests.push({url, body: structuredClone(body), signal, headers});
      events.push(requests.length === 1 ? 'transcribe' : 'review');
      const text = JSON.stringify(requests.length === 1 ? {sources} : {sourceCorrections, prefill, paperAmounts});
      return serving
        ? {candidates: [{finishReason: 'STOP', content: {parts: [{text}]}}]}
        : {status: 'completed', output: [{type: 'message', content: [{type: 'output_text', text}]}]};
    };
    const model = slipModel(serving ? vertexClient('test-project', 'gemini-3.8-flash', request, serving)
      : responsesClient(provider, modelName, request));
    const result = await interpret(model, Buffer.from('photo'), async () => {
      events.push('load catalog');
      return activeCatalog;
    }, deadline());
    assert.deepEqual(events, ['transcribe', 'load catalog', 'review']);
    assert.deepEqual(result.sources, [...sources.slice(0, -1), ...sourceCorrections]);
    assert.equal(result.prefill.items[0].productId.value, productId);
    assert.deepEqual(result.prefill.items[0].quantity, {value: 1, confidence: 'low', sourceLineIds: [sources[0].id]});
    assert.deepEqual(result.prefill.items[1].quantity, {...unknown(), sourceLineIds: [sources[1].id]});
    assert.deepEqual(result.prefill.items[2].quantity, recoveredQuantity);
    assert.equal(result.prefill.items[2].productId.value, id);
    const [transcription, review] = requests.map(({body}) => body);
    const transcriptionPrompt = serving ? transcription.systemInstruction.parts[0].text : transcription.instructions;
    const reviewPrompt = serving ? review.systemInstruction.parts[0].text : review.instructions;
    assert.match(transcriptionPrompt, /Mark an illegible count as \[unclear\]/);
    assert.match(transcriptionPrompt, /digits overlapping the printed row numbers/);
    assert.match(reviewPrompt, /Re-read each item on the photo/);
    assert.match(reviewPrompt, /no written unit count for an item, suggest quantity 1 with low confidence/);
    assert.match(reviewPrompt, /written count is unclear or conflicting, set quantity to null/);
    for (const {url, body, headers} of requests) {
      assert.equal(body.tools, undefined);
      if (serving) {
        assert.equal(url, `https://${host}/v1/projects/test-project/locations/${serving.location}/publishers/google/models/gemini-3.8-flash:generateContent`);
        assert.equal(headers['X-Vertex-AI-LLM-Request-Type'], serving.requestType);
        assert.equal(body.generationConfig.responseMimeType, 'application/json');
      } else {
        assert.equal(body.model, modelName);
        assert.equal(body.text.format.type, 'json_schema');
        if (provider === 'deepseek') {
          assert.equal(url, 'https://api.deepseek.com/responses');
          assert.equal(body.store, undefined);
          assert.equal(body.text.format.strict, undefined);
        } else {
          assert.equal(url, 'https://api.openai.com/v1/responses');
          assert.equal(body.store, false);
          assert.equal(body.text.format.strict, true);
        }
      }
    }
    if (serving) {
      assert.equal(transcription.contents[0].parts[0].inlineData.data, 'cGhvdG8=');
      assert.deepEqual(review.contents[0].parts, [
        {text: JSON.stringify({sources, catalog: activeCatalog})},
        transcription.contents[0].parts[0],
      ]);
    } else {
      assert.equal(transcription.input[0].content[0].image_url, 'data:image/jpeg;base64,cGhvdG8=');
      assert.deepEqual(review.input[0].content, [
        {type: 'input_text', text: JSON.stringify({sources, catalog: activeCatalog})},
        transcription.input[0].content[0],
      ]);
    }
  });
}

test('storage upload and task dispatch use generation guards and metadata-only queue payloads', async () => {
  const requests=[];
  const request=async (url,options) => {
    requests.push({url,options});
    if(url.includes('storage')) {
      if(options.method==='POST') return new Response(null,{status:412});
      if(options.method==='DELETE') return new Response(null,{status:404});
      return Response.json({generation:'123',metadata:{checksum:'hash'}});
    }
    return new Response(null,{status:409});
  };
  const storage=bucketStorage('fixture',request);
  assert.equal(await storage.save('order-slips/test.jpg',Buffer.from('photo'),'hash'),'123');
  await assert.rejects(storage.save('order-slips/test.jpg',Buffer.from('changed'),'other'),/conflicts/);
  await storage.remove('order-slips/test.jpg','123');
  await taskQueue('fixture','northamerica-northeast1','slips@fixture.iam.gserviceaccount.com',request)({id,dispatch_generation:4});
  assert.match(requests[0].url,/ifGenerationMatch=0/);
  assert.match(requests.at(-2).url,/generation=123&ifGenerationMatch=123/);
  const task=JSON.parse(requests.at(-1).options.body).task;
  assert.deepEqual(JSON.parse(Buffer.from(task.httpRequest.body,'base64')),{data:{taskId:id,generation:4}});
  assert.equal(task.httpRequest.url,task.httpRequest.oidcToken.audience);
});


for (const [provider, endpoint] of [['openai','https://api.openai.com/v1/responses'], ['deepseek','https://api.deepseek.com/responses']]) {
  test(`${provider} reads only its configured secret and sends its key as authorization`, async t => {
    const urls=[];
    const signal=deadline();
    const fetch=t.mock.method(globalThis,'fetch',async (url,options)=>{
      assert.equal(url,endpoint);
      assert.equal(options.headers.Authorization,'Bearer fixture-key');
      assert.equal(options.signal,signal);
      assert.doesNotMatch(options.body,/fixture-key/);
      return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:'{}'}]}]});
    });
    const google=async url=>{
      urls.push(url);
      return Response.json({payload:{data:Buffer.from('fixture-key').toString('base64')}});
    };
    const model=await createProvider({provider,model:'fixture-model'},'fixture',google, selected => {
      assert.equal(selected,provider);
      return `test-${selected}-key`;
    },signal,()=>assert.fail('External provider should not resolve Vertex settings'));
    await model.transcribe(Buffer.from('image'),signal);
    assert.deepEqual(urls,[`https://secretmanager.googleapis.com/v1/projects/fixture/secrets/test-${provider}-key/versions/latest:access`]);
    assert.equal(fetch.mock.callCount(),1);
  });
}

test('shared model clients distinguish malformed output from transport errors', async () => {
  const signal = deadline();
  const request = {
    instructions: 'Return JSON', inputs: [{type: 'text', text: 'fixture'}],
    schema: {name: 'fixture', definition: {}}, maxOutputTokens: 50, signal,
  };
  const badVertex = vertexClient('fixture', 'test-model', async () => ({
    candidates: [{finishReason: 'STOP', content: {parts: [{text: '{broken'}]}}],
  }), {location: 'us', requestType: 'shared'});
  const badResponses = responsesClient('deepseek', 'test-model', async () => ({
    status: 'incomplete', output: [{type: 'message', content: [{type: 'output_text', text: '{"partial":'}]}],
  }));
  for (const [client, expected] of [[badVertex, '{broken'], [badResponses, '{"partial":']]) {
    const outputs = [];
    await assert.rejects(client.generateJson({...request, onOutputText: text => outputs.push(text)}),
      {message: 'Invalid structured model response'});
    assert.deepEqual(outputs, [expected]);
    await assert.rejects(slipModel(client).transcribe(Buffer.from('image'), signal), {message: 'Invalid slip preview'});
  }
  const transportError = new Error('transport failed');
  const unreachable = responsesClient('openai', 'test-model', async () => { throw transportError; });
  await assert.rejects(slipModel(unreachable).transcribe(Buffer.from('image'), signal), error => error === transportError);
});
