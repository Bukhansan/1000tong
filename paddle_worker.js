'use strict';

importScripts('./paddle_vendor/ort.wasm.min.js');
ort.env.wasm.numThreads=1;
ort.env.wasm.wasmPaths=new URL('./paddle_vendor/',self.location).href;
const directory=new URL('./paddle_vendor/',self.location);
let model;

async function initialize() {
  const [session,r]=await Promise.all([
    ort.InferenceSession.create(new URL('rec.onnx',directory).href,{executionProviders:['wasm']}),
    fetch(new URL('dict.txt',directory))
  ]);
  if(!r.ok)throw new Error('문자표 파일을 찾지 못했습니다.');
  const labels=['',...(await r.text()).replace(/\r/g,'').trimEnd().split('\n'),' '];
  return {session,labels};
}
function decode(predictions,offset,steps,classes,labels) {
  let previous=0,text='',scores=[];
  for(let t=0;t<steps;t++){
    const start=offset+t*classes;
    let best=0;
    for(let c=1;c<classes;c++)if(predictions[start+c]>predictions[start+best])best=c;
    if(best!==previous&&best!==0){const token=labels[best]??'';text+=token;if(/[가-힣a-z]/i.test(token))scores.push(predictions[start+best]);}
    previous=best;
  }
  return {text,confidence:scores.length?scores.reduce((a,b)=>a+b,0)/scores.length:null};
}
async function recognize(bitmap,layout) {
  const cold=!model, started=performance.now();
  model ??= initialize().catch(error=>{model=null;throw error;});
  const {session,labels}=await model;
  const initMs=performance.now()-started;
  const {columns,pitch,left,rows,classic,regions,wideLabel,adaptive,glyphs}=layout;
  const height=48, offset=classic?.026:pitch*(wideLabel?.166:.146), strip=classic?.020:pitch*(wideLabel?.176:.135);
  const relativeWidth=pitch*.69;
  const batches=regions
    ? Array.from({length:Math.ceil(regions.length/6)},(_,i)=>regions.slice(i*6,i*6+6))
    : rows.map(end=>Array.from({length:columns},(_,col)=>[
      (left+pitch*(col+(adaptive?.21:.26)))*bitmap.width,
      end*bitmap.height-offset*bitmap.width,relativeWidth*bitmap.width,strip*bitmap.width
    ]));
  const width=glyphs?64:regions?320:Math.max(64,Math.round(height*relativeWidth/strip));
  const canvas=new OffscreenCanvas(width,height);
  const context=canvas.getContext('2d',{willReadFrequently:true});
  const pixelsPerCrop=width*height, results=[];
  for(const batch of batches) {
    const input=new Float32Array(batch.length*3*pixelsPerCrop);
    for(const [col,[x,y,w,h]] of batch.entries()) {
      if(regions){context.fillStyle=glyphs?'#eeeeee':'#202020';context.fillRect(0,0,width,height);}
      context.drawImage(bitmap,x,y,w,h,0,0,regions?Math.min(width,Math.round(height*w/h)):width,height);
      const pixels=context.getImageData(0,0,width,height).data;
      const start=col*3*pixelsPerCrop;
      for(let p=0;p<pixelsPerCrop;p++)for(let ch=0;ch<3;ch++)input[start+ch*pixelsPerCrop+p]=pixels[p*4+2-ch]/127.5-1;
    }
    const tensor=new ort.Tensor('float32',input,[batch.length,3,height,width]);
    const output=(await session.run({[session.inputNames[0]]:tensor}))[session.outputNames[0]];
    try {
      const [,steps,classes]=output.dims;
      for(let col=0;col<batch.length;col++)results.push(decode(output.data,col*steps*classes,steps,classes,labels));
    } finally {output.dispose();tensor.dispose();}
  }
  return {results,initMs,cold,inferenceMs:performance.now()-started-initMs};
}
self.onmessage=async({data:{bitmap,layout}})=>{
  try {self.postMessage(await recognize(bitmap,layout));}
  catch(error){self.postMessage({error:error.message});}
  finally {bitmap.close();}
};
