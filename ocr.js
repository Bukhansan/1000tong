'use strict';

const LocalOCR = (() => {
  const el = id => document.getElementById(id);
  const base = new URL('./ocr_vendor/',document.baseURI);
  const path = name => new URL(name,base).href;
  const files = [];
  const kinds = {'general-list':'보유 장수 목록','general-detail':'보유 장수 상세','tactic-list':'보유 전법 목록','tactic-detail':'전법 상세'};
  let worker, generation=0, running=false, detailProgress=0, undo, engine, activity;
  const generalKind = kind => kind.startsWith('general');
  const docRows = kind => generalKind(kind)
    ? (catalog?.generals ?? []).filter(g=>serverStatus(g.name)!=='unavailable')
    : kind==='tactic-detail' ? [...(catalog?.inherit_tactics ?? []),...(catalog?.unique_tactics ?? [])]
      : (catalog?.inherit_tactics ?? []).filter(t=>t.s1_available!==false);
  const clean = name => String(name).normalize('NFKC').replace(/\s/g,'').toLowerCase();
  const number = (value,min,max) => value!=='' && /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value)>=min && Number(value)<=max ? Number(value) : null;
  const manual = new Map();
  const timing = {batches:[],images:[]};
  let searchKind='general-list';
  function canvas(image, box=[0,0,1,1], zoom=1) {
    const [x,y,w,h]=box.map((v,i)=>v*(i%2?image.height:image.width));
    const scale=Math.min(zoom,1900/Math.max(w,h));
    const output=document.createElement('canvas');
    output.width=Math.max(1,Math.round(w*scale));
    output.height=Math.max(1,Math.round(h*scale));
    const ctx=output.getContext('2d');
    ctx.filter='grayscale(1) contrast(1.28)';
    ctx.drawImage(image,x,y,w,h,0,0,output.width,output.height);
    return output;
  }
  const stopWorker = () => {
    const previous=worker;
    worker=null;
    return previous?.terminate();
  };
  async function loadEngine() {
    if (window.Tesseract) return;
    engine ??= new Promise((resolve,reject)=>{
      const s=document.createElement('script');
      s.src=path('tesseract.min.js');
      s.onload=resolve;
      s.onerror=()=>{engine=null;s.remove();reject(new Error('OCR 엔진 파일을 불러오지 못했습니다.'));};
      document.head.append(s);
    });
    await engine;
  }
  const tacticOwnership = text => /미\s*습득|잠금|전승\s*가능|미\s*보유|훈\s*련|훈\s*련\s*도/.test(text) ? 'blocked'
    : /습득\s*완료|보유\s*중|장착\s*중/.test(text) ? 'owned' : 'unknown';
  const tacticEvidence = text => /전법\s*설명|훈련\s*조건|전승\s*(?:소모|비용|출처|후)|전법\s*유형/.test(text);
  const namePatterns=new Map();
  function matches(line, records) {
    const source=line.normalize('NFKC');
    const found=records.filter(record=>{
      let pattern=namePatterns.get(record.name);
      if (!pattern) {
        const token=[...clean(record.name)].map(c=>c.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('\\s*');
        pattern=new RegExp('(?:^|[^가-힣a-z])'+token+'(?=$|[^가-힣a-z])','i');
        namePatterns.set(record.name,pattern);
      }
      return pattern.test(source);
    });
    return found.filter(row=>!found.some(other=>other!==row&&clean(other.name).includes(clean(row.name))&&clean(other.name)!==clean(row.name)));
  }
  const variantGroups=[
    ['제갈량','SP제갈량'],['노식','SP노식'],['여포','40주년 여포']
  ];
  function variantChoices(item,records) {
    const group=variantGroups.find(([base])=>clean(base)===clean(item.name));
    if(!group)return [];
    return group.slice(1).map(name=>records.find(g=>clean(g.name)===clean(name))).filter(Boolean);
  }
  function cardName(text) {
    return clean(text).replace(/^(?:lv\.?)?\d{1,2}[^가-힣a-z0-9]*/i,(prefix,offset,whole)=>{
      // Keep the 40주년 prefix if it occurs without a preceding level.
      return /^40주년/.test(whole)?prefix:'';
    });
  }
  const ownedGeneralTitle=text=>/보유\s*장수|내\s*장수|장수\s*보유/.test(text);
  const otherRoster=text=>/미\s*보유|도감|모집\s*확률|미\s*획득|미\s*등록/.test(text);
  function detailRows(records) {
    const byName=new Map();
    for(const item of records) {
      const key=clean(item.name);
      if(!byName.has(key))byName.set(key,proposal(item,{ownership:'unknown',reason:'상세 조회 · 등록 대상 아님'}));
      else {
        const candidate=byName.get(key);
        candidate.id='';
        candidate.reason='동명 고유·전승 전법 · 종류 확인 필요';
      }
    }
    return [...byName.values()];
  }
  function physicalLines(data) {
    const lines=data.lines??[];
    if(!lines.length)return undefined;
    if(lines.some(line=>!line.bbox))return lines;
    const bands=[];
    for(const line of [...lines].sort((a,b)=>(a.bbox.y0+a.bbox.y1)-(b.bbox.y0+b.bbox.y1))) {
      const {y0,y1}=line.bbox, center=(y0+y1)/2, height=y1-y0;
      const previous=bands.at(-1);
      // A state cell can be separate from its name cell in sparse-text segmentation.
      if(previous&&Math.abs(center-previous.center)<=Math.min(height,previous.height)*.36)previous.lines.push(line);
      else bands.push({center,height,lines:[line]});
    }
    return bands.map(({lines:parts})=>{
      parts.sort((a,b)=>a.bbox.x0-b.bbox.x0);
      return {text:parts.map(line=>line.text.trim()).join(' '),confidence:Math.min(...parts.map(l=>l.confidence??0)),
        bbox:parts[0].bbox,ambiguous:parts.filter(l=>matches(l.text,docRows('tactic-list')).length).length>1};
    });
  }
  function proposal(item, options={}) {
    return {id:item?.id ?? '',name:item?.name ?? options.name ?? '이름 미인식',level:'',rank:'',awake:'',count:'',status:'',copy:'',
      include:false,normal:false,...options};
  }
  function parseLines(data,kind,bitmap,layout,meters,rosterProof=null) {
    const generals=generalKind(kind), records=docRows(kind), found=[];
    const groups=new Map();
    for (const line of (generals?(data.lines?.length?data.lines:undefined):physicalLines(data)) ?? data.text.split(/\n/).map(text=>({text}))) {
      if (layout && line.words?.length) {
        for (const word of line.words) {
          const spot=layout.cell(word.bbox);
          if (!spot.end) continue;
          const key=spot.end+'|'+spot.column;
          const group=groups.get(key) ?? {words:[],spot};
          group.words.push(word);
          groups.set(key,group);
        }
      } else {
        const group={text:line.text, confidence:line.confidence ?? 0, bbox:line.bbox,ambiguous:line.ambiguous};
        groups.set(groups.size,group);
      }
    }
    for (const group of groups.values()) {
      const line=group.words?.map(w=>w.text.trim()).join(' ') ?? group.text;
      const exact=matches(line,records);
      const normalized=line.replace(/[^가-힣\da-zA-Z .]/g,' ').trim();
      if (!exact.length) {
        if (layout && /[가-힣]{2,}/.test(normalized))
          found.push(proposal(null,{name:normalized,reason:'카드 이름 확인',spot:group.spot}));
        continue;
      }
      for (const item of exact) {
        const variants=generals ? variantChoices(item,records) : [];
        const listed=Boolean(group.spot)||Boolean(rosterProof&&group.bbox&&group.bbox.y0>=rosterProof.top&&group.bbox.y1<=rosterProof.bottom);
        const ownership=generals ? (listed?'owned':'unknown') : group.ambiguous||exact.length!==1||/고유\s*전법/.test(line)?'unknown':tacticOwnership(line);
        if (ownership==='blocked') {(meters.blockedTactics??=[]).push({id:item.id,state:'not-learned-or-training'});continue;}
        const compact=clean(line);
        const textConfidence=group.words?.length ? Math.min(...group.words.filter(w=>/[가-힣]/.test(w.text)).map(w=>w.confidence)) : group.confidence;
        const confident=typeof textConfidence==='number' && Number.isFinite(textConfidence) && textConfidence>=72;
        const nameLabel=cardName(compact).replace(/^[^가-힣a-z]+/,'').replace(/[^가-힣a-z]+$/,'');
        const croppedName=compact.replace(/^[^가-힣]{0,3}(?:lv\.?)?\d{1,2}(?=[가-힣a-z])/i,'');
        const exactLine=generals ? (nameLabel===clean(item.name)||croppedName===clean(item.name))&&listed
          : exact.length===1&&ownership==='owned';
        const rankStarted=performance.now();
        const rank=generals&&group.spot?OCRLayout.iconRank(bitmap,group.spot,item.stars):null;
        meters.icons=(meters.icons ?? 0)+performance.now()-rankStarted;
        found.push(proposal(item,{
          id:variants.length?'':item.id,choices:variants.length?[item,...variants]:null,
          normal:!variants.length&&confident&&exactLine&&ownership==='owned',
          reason:variants.length?'일반·SP·40주년 구분 필요':ownership==='unknown'?(generals?'보유 목록 근거 확인 필요':'실제 습득 여부 확인 필요'):'이름 인식 확인', ownership,
          checks:{name:exactLine,confidence:confident,ownership:ownership==='owned',variant:!variants.length},
          observation:line, spot:group.spot, nameBox:group.bbox, rankHint:rank, confidence:Number.isFinite(textConfidence)?textConfidence/100:null,engine:'tesseract',ownershipEvidence:generals?(group.spot?'장수 보유 목록의 카드 영역':listed?'보유 목록 제목과 이름 행 일치':'카드 영역 및 보유 목록 근거 불확실'):'습득 상태를 표시한 전법 행',
          levelHint:(line.match(generals?/^\s*(\d{1,2})\s+[가-힣]/:/\bLv\.?\s*(\d{1,2})/i)?.[1] ?? '')
        }));
      }
    }
    return found;
  }
  async function read(session, image, mode, meter, hangulOnly=false) {
    const start=performance.now();
    meter.tesseractCalls=(meter.tesseractCalls??0)+1;
    try {
      await session.setParameters({tessedit_pageseg_mode:String(mode),tessedit_char_blacklist:hangulOnly?'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ':''});
      const {data}=await session.recognize(image,{}, {text:true,blocks:true});
      if(!data.lines&&Array.isArray(data.blocks))
        data.lines=data.blocks.flatMap(block=>(block.paragraphs??[]).flatMap(paragraph=>paragraph.lines??[]));
      return data;
    } finally {
      meter.text=(meter.text ?? 0)+performance.now()-start;
      image.width=1;
      image.height=1;
    }
  }
  let paddleWorker;
  let paddleReject;
  function stopPaddle() {
    paddleWorker?.terminate();
    paddleWorker=null;
    paddleReject?.(new Error('인식 중지'));
    paddleReject=null;
  }
  async function paddleRead(bitmap,layout,meter) {
    const start=performance.now();
    const copy=await createImageBitmap(bitmap);
    meter.paddleStatus='started';
    const result=await new Promise((resolve,reject)=>{
      const session=paddleWorker ??= new Worker(new URL('./paddle_worker.js?v=4.2.2',document.baseURI));
      let settled=false;
      const finish=(error,rows)=>{
        if(settled)return;
        settled=true;
        clearTimeout(timeout);
        paddleReject=null;
        if(error) {
          session.terminate();
          if(paddleWorker===session)paddleWorker=null;
          reject(error);
        } else resolve(rows);
      };
      const timeout=setTimeout(()=>finish(new Error('장수 모델 응답 초과')),20000);
      paddleReject=finish;
      session.onmessage=({data})=>finish(data.error?new Error(data.error):null,data);
      session.onerror=()=>finish(new Error('장수 모델 로딩 실패'));
      session.postMessage({bitmap:copy,layout},[copy]);
    });
    meter.paddleStatus='completed';
    meter.paddle=(meter.paddle??0)+performance.now()-start;
    meter.paddleInit=result.initMs;meter.paddleInference=result.inferenceMs;meter.paddleCold=result.cold;
    return result;
  }
  const paddleNameTrusted=confidence=>Number.isFinite(confidence)&&confidence>=.85;
  const trustedSlots=rows=>new Set(rows.filter(row=>row.id&&row.checks?.name&&row.checks?.confidence&&row.checks?.variant).map(slotKey));
  const slotKey=row=>row.spot?.end+'|'+row.spot?.column;
  const blockedRoster=text=>otherRoster(text)||tacticEvidence(text)||/병종\s*적성|상세\s*정보/.test(text);
  async function identifyFactions(bitmap,grid,meter) {
    const started=performance.now();
    const width=grid.pitch*bitmap.width;
    const regions=grid.rows.flatMap(end=>Array.from({length:grid.columns},(_,column)=>[
      (grid.left+grid.pitch*(column+(grid.adaptive?.145:grid.classic?.15:.09)))*bitmap.width,end*bitmap.height-width*.255,width*.14,width*.12
    ]));
    try{
      const {results}=await paddleRead(bitmap,{regions,glyphs:true},{});
      const map=new Map();
      const badge=document.createElement('canvas');
      badge.width=30;badge.height=26;
      const ctx=badge.getContext('2d',{willReadFrequently:true});
      // Palette of the colored diamond's interior, independent of the recognized name.
      const palette={위:[117,142,159],촉:[122,168,123],오:[151,103,103],군:[159,145,113],한:[147,96,73]};
      function badgeColor(region){
        ctx.drawImage(bitmap,...region,0,0,badge.width,badge.height);
        const pixels=ctx.getImageData(0,0,badge.width,badge.height).data;
        const votes={};
        for(let i=0;i<pixels.length;i+=4){
          for(const [name,rgb] of Object.entries(palette)){
            const delta=rgb.reduce((sum,v,j)=>sum+(pixels[i+j]-v)**2,0);
            if(delta<=20**2)votes[name]=(votes[name]??0)+1;
          }
        }
        const [[winner,amount]=[],[,next=0]=[]]=Object.entries(votes).sort((a,b)=>b[1]-a[1]);
        return {faction:amount>=(grid.adaptive||grid.classic?35:38)&&amount>=next*2?winner:null,votes};
      }
      meter.factionSlots=results.map(({text,confidence},index)=>{
        const key=slotKey({spot:{end:grid.rows[Math.floor(index/grid.columns)],column:index%grid.columns}});
        const value=clean(text).replace(/^[^가-힣]+|[^가-힣]+$/g,'');
        const glyph=/^[위촉오군한]$/.test(value)&&paddleNameTrusted(confidence)?value:null;
        const color=badgeColor(regions[index]);
        const faction=glyph&&color.faction&&glyph!==color.faction?null:color.faction;

        map.set(key,faction);
        return {index,text,confidence,glyph,color,faction,region:regions[index]};
      });
      return map;
    }catch(error){
      meter.factionError=error.message;
      return new Map();
    }finally{meter.factionMs=performance.now()-started;}
  }
  function qualifyGeneral(row,faction,listed) {
    const variants=(row.choices??[]).filter(candidate=>candidate.faction===faction);
    if(row.checks?.variant===false&&variants.length===1&&row.checks?.name){
      row.id=variants[0].id;row.name=variants[0].name;row.checks.variant=true;row.choices=null;
    }
    const item=aliases('general-list',row.id);
    row.faction=faction??null;
    row.ownership='unknown';
    row.ownershipEvidence=null;
    row.rankHint=null;
    row.checks={...row.checks,ownership:listed,list:listed,faction:Boolean(item&&item.faction===faction)};
    row.agreement=item&&row.checks.name?1:row.agreement??0;
    row.normal=Boolean(item&&listed&&row.agreement>=.9&&row.checks.variant&&row.checks.faction);
    row.ownership=listed?'owned':'unknown';
    const uncertainType=item&&(row.specialMarker||trialCandidates().includes(item.name)||['SP노식','40주년 여포'].includes(item.name));
    if(row.normal&&uncertainType){row.normal=false;row.reason='체험·등용·특별 이용 유형 확인 필요';}
    else if(row.normal){row.status='영구';row.reason=null;}
    else if(row.dbMissing)return;
    else if(!listed)row.reason='장수 목록 유형 확인 필요';
    else if(item&&!row.checks.faction)row.reason='진영 확인 필요';
  }
  function hasUsageMarker(bitmap,grid,spot) {
    if(!grid.adaptive)return false;
    const sample=document.createElement('canvas');
    sample.width=18;sample.height=36;
    const ctx=sample.getContext('2d',{willReadFrequently:true});
    const pitch=grid.pitch*bitmap.width;
    const x=(grid.left+grid.pitch*spot.column)*bitmap.width;
    const y=spot.end*bitmap.height-pitch*1.4;
    if(y<bitmap.height*.074)return false;
    ctx.drawImage(bitmap,x+pitch*.79,y+pitch*.34,pitch*.15,pitch*.25,0,0,18,36);
    const data=ctx.getImageData(0,0,18,36).data;
    let dark=0;
    const bars=[];
    let run=0;
    for(let i=0;i<data.length;i+=4){
      const [r,g,b]=data.subarray(i,i+3);
      run=r>=172&&g>=108&&r-g>=30&&g-b>=45?run+1:0;
      if(run===5)bars.push(Math.floor(i/72));
      if(i%72===68)run=0;
      if(r<124&&g<92&&b<73)dark++;
    }
    return dark>=175&&bars.some(y=>y>=6&&y<=19)&&bars.some(y=>y>=22&&y<=33);
  }
  function focusedNameCanvas(bitmap,grid,spot) {
    const pitch=grid.pitch*bitmap.width;
    const output=document.createElement('canvas');
    output.width=Math.round(pitch*.23*6)+40;
    output.height=Math.round(pitch*.134*6)+40;
    const ctx=output.getContext('2d',{willReadFrequently:true});
    ctx.fillStyle='#fff';ctx.fillRect(0,0,output.width,output.height);
    ctx.imageSmoothingQuality='high';
    ctx.drawImage(bitmap,Math.round((grid.left+grid.pitch*(spot.column+.452))*bitmap.width),
      Math.round(spot.end*bitmap.height-pitch*.199),Math.round(pitch*.23),Math.round(pitch*.134),20,20,output.width-40,output.height-40);
    const pixels=ctx.getImageData(20,20,output.width-40,output.height-40);
    const values=new Uint8Array(pixels.data.length/4);
    const hist=new Uint32Array(256);
    for(let i=0;i<values.length;i++){
      values[i]=Math.round(.299*pixels.data[i*4]+.587*pixels.data[i*4+1]+.114*pixels.data[i*4+2]);
      hist[values[i]]++;
    }
    const bound=reverse=>{
      let sum=0;
      for(let step=0;step<256;step++){
        const value=reverse?255-step:step;
        sum+=hist[value];
        if(sum>=values.length*.02)return value;
      }
      return reverse?255:0;
    };
    const min=bound(false), max=bound(true);
    for(let i=0;i<values.length;i++){
      const value=255-Math.round(255*Math.max(0,Math.min(1,(values[i]-min)/Math.max(1,max-min))));
      pixels.data[i*4]=pixels.data[i*4+1]=pixels.data[i*4+2]=value;
    }
    ctx.putImageData(pixels,20,20);
    return output;
  }
  async function recognizeNames(bitmap,grid,meter) {
    const result=await paddleRead(bitmap,grid,meter);
    const matchesStarted=performance.now();
    const names=new Map(docRows('general-list').map(g=>[clean(g.name),g]));
    const output=[];
    for(const [i,{text,confidence}] of result.results.entries()) {
      if(grid.empty?.[i])continue;
      const normalized=clean(text).replace(/^[“”‘’'".,]+|[“”‘’'".,]+$/g,''), name=cardName(normalized), item=names.get(name);
      (meter.paddleSlots??=[]).push({index:i,text,confidence,match:item?.name??null});
      const column=i%grid.columns,line=Math.floor(i/grid.columns);
      if(!item&&!/[가-힣]{2,}/.test(name))continue;
      const spot={column,end:grid.rows[line],left:grid.left,pitch:grid.pitch,classic:Boolean(grid.classic)};
      if(!item){
        if(['장윤','진무'].includes(name)){
          output.push(proposal(null,{name,spot,confidence,dbMissing:true,engine:'paddle',reason:'기준 DB 누락 · 관리자 검증 필요'}));
          continue;
        }
        const suggested=nameMatch(name,[...names.values()]);
        output.push(proposal(null,{name,spot,confidence,agreement:suggested.agreement,choices:suggested.choices,engine:'paddle',reason:'기준 DB 이름 불일치'}));continue;}
      const choices=variantChoices(item,[...names.values()]);
      const specialMarker=hasUsageMarker(bitmap,grid,spot);
      const level=number(normalized.match(/^(?:lv\.?)?(\d{1,2})(?=[가-힣a-z])/i)?.[1]??'',1,50);
      const rank=OCRLayout.iconRank(bitmap,spot,item.stars);
      const certain=paddleNameTrusted(confidence);
      output.push(proposal(item,{id:choices.length?'':item.id,choices:choices.length?[item,...choices]:null,
        normal:!choices.length&&certain,checks:{name:true,confidence:certain,ownership:true,variant:!choices.length},ownership:'owned',confidence,engine:'paddle',ownershipEvidence:'장수 보유 목록의 카드 영역',
        levelHint:level??'',rankHint:rank,spot,specialMarker,
        reason:choices.length?'일반·SP·40주년 구분 필요':certain?'기준 DB 이름 일치':'이름 인식 신뢰도 확인'}));
    }
    meter.match=performance.now()-matchesStarted;
    return {rows:output,raw:result.results.map(row=>row.text).join('\n')};
  }
  function nameMatch(text,records) {
    const word=clean(text).replace(/[^가-힣a-z0-9]/g,'');
    if(!word)return {item:null,agreement:0,choices:[]};
    const candidates=records.map(item=>{
      const name=clean(item.name).replace(/[^가-힣a-z0-9]/g,'');
      let prev=Array.from({length:name.length+1},(_,i)=>i);
      for(const [i,letter] of [...word].entries()){
        const next=[i+1];
        for(const [j,expected] of [...name].entries())
          next.push(Math.min(prev[j+1]+1,next[j]+1,prev[j]+Number(letter!==expected)));
        prev=next;
      }
      return {item,score:1-prev.at(-1)/Math.max(name.length,word.length)};
    }).sort((a,b)=>b.score-a.score);
    const [first,second]=candidates;
    return {item:first?.score>=.9&&first.score!==second?.score?first.item:null,
      agreement:first?.score??0,choices:candidates.filter(x=>x.score>=.5).slice(0,4).map(x=>x.item)};
  }
  function tacticState(text) {
    const value=clean(text).replace(/^[oO](?=\/)/,'0');
    const placement=value.match(/^([01])\/1$/);
    if(placement)return {remaining:Number(placement[1]),trainingProgress:100};
    const training=value.match(/^훈련도?(\d{1,3})%$/);
    if(training&&Number(training[1])<100)return {remaining:null,trainingProgress:Number(training[1])};
    return null;
  }
  function rowCells(bitmap,table,column,isName) {
    const [left,right]=table.columns[column];
    return table.rows.map(([top,bottom])=>{
      const pitch=bottom-top;
      return [(left+(right-left)*(isName?.23:.12))*bitmap.width,(top+pitch*.19)*bitmap.height,
        (right-left)*(isName?.75:.76)*bitmap.width,pitch*.61*bitmap.height];
    });
  }
  async function readCells(bitmap,regions,meter,enhance=false,hangulOnly=false) {
    if(!regions.length)return [];
    const out=document.createElement('canvas'), stride=92;
    out.width=490;out.height=stride*regions.length;
    const ctx=out.getContext('2d',{willReadFrequently:true});
    ctx.fillStyle='#fff';ctx.fillRect(0,0,out.width,out.height);
    regions.forEach((region,i)=>{
      const [, , width,height]=region, w=Math.min(460,Math.round(width*2)),h=Math.min(79,Math.round(height*2)),y=i*stride+5;
      ctx.drawImage(bitmap,...region,12,y,w,h);
      const block=ctx.getImageData(12,y,w,h);
      const hist=new Uint32Array(256), values=new Uint8Array(w*h);
      for(let j=0;j<values.length;j++){
        values[j]=Math.max(block.data[j*4],block.data[j*4+1],block.data[j*4+2]);
        hist[values[j]]++;
      }
      let upper=255,count=0;
      while(upper>52&&(count+=hist[upper])<values.length*.03)upper--;
      const floor=enhance?Math.max(48,upper*.42):49;
      const ceiling=Math.max(floor+16,upper);
      for(const [i,v] of values.entries()){
        const tone=255-Math.round(255*Math.min(1,Math.max(0,(v-floor)/(ceiling-floor))));
        block.data[i*4]=block.data[i*4+1]=block.data[i*4+2]=tone;
      }
      ctx.putImageData(block,12,y);
    });
    const data=await read(worker,out,6,meter,hangulOnly), fields=regions.map(()=>[]);
    for(const line of data.lines??[])for(const word of line.words??[]){
      const {y0,y1}=word.bbox;
      fields[Math.floor((y0+y1)/2/stride)]?.push(word);
    }
    return fields.map(words=>words.sort((a,b)=>a.bbox.x0-b.bbox.x0).map(w=>w.text.trim()).join(' '));
  }
  async function readTacticTable(bitmap,table,meter,cycle) {
    const header=await read(worker,canvas(bitmap,table.header,1.85),7,meter);
    if(cycle!==generation)return null;
    const outerHeaders=/전법\s*명/.test(header.text)&&/배치\s*가능/.test(header.text);
    const title=table.cells?await read(worker,canvas(bitmap,[.021,.053,.24,.047],2.8),7,meter):null;
    if(cycle!==generation)return null;
    const headingVerified=outerHeaders&&(table.cells?clean(title.text)==='전법':/유\s*형/.test(header.text)&&/발\s*동/.test(header.text));
    const pixels=region=>region.map((v,i)=>v*(i%2?bitmap.height:bitmap.width));
    const nameCells=table.cells?table.cells.map(x=>pixels(x.name)):rowCells(bitmap,table,0,true);
    const stateCells=table.cells?table.cells.map(x=>pixels(x.status)):rowCells(bitmap,table,2,false);
    const names=await readCells(bitmap,nameCells,meter,false,Boolean(table.cells));
    if(cycle!==generation)return null;
    const states=await readCells(bitmap,stateCells,meter,true);
    if(cycle!==generation)return null;
    const records=docRows('tactic-list'), rows=[];
    const initial=names.map(text=>nameMatch(text,records));
    const incomplete=names.map((_,i)=>i).filter(i=>!initial[i].item);
    let retry=[];
    if(incomplete.length) {
      try {retry=(await paddleRead(bitmap,{regions:incomplete.map(i=>nameCells[i])},meter)).results.map(r=>r.text);}
      catch(error){meter.tacticRetryError=error.message;}
    }
    if(cycle!==generation)return null;
    const uncertainStates=states.map((text,i)=>tacticState(text)?null:i).filter(i=>i!==null);
    let retryStates=[];
    if(uncertainStates.length){
      try {retryStates=(await paddleRead(bitmap,{regions:uncertainStates.map(i=>stateCells[i])},meter)).results.map(r=>r.text);}
      catch(error){meter.tacticStateRetryError=error.message;}
    }
    if(cycle!==generation)return null;
    const expanded=table.expanded||Boolean(table.cells&&states.some((text,i)=>{
      const tokens=text+' '+(retryStates[uncertainStates.indexOf(i)]??'');
      return /만\s*렙|효\s*과\s*보기|목표가|연소/.test(tokens)||/30\s*%/.test(tokens)&&!tacticState(text)&&!tacticState(retryStates[uncertainStates.indexOf(i)]??'');
    }));
    meter.tacticTable={...table,expanded,heading:header.text,title:title?.text??null,headingVerified,slots:[]};
    for(const [index,name] of names.entries()){
      const second=retry[incomplete.indexOf(index)];
      const alternative=second?nameMatch(second,records):null;
      const result=alternative?.agreement>initial[index].agreement?alternative:initial[index];
      const recovered=retryStates[uncertainStates.indexOf(index)];
      const blocked=/미\s*(?:습득|보유)|잠금|전승\s*가능/.test(states[index]+' '+(recovered??''));
      const state=blocked?null:tacticState(states[index])??tacticState(recovered??''), item=result.item;
      const normal=Boolean(headingVerified&&item&&state&&!expanded);
      meter.tacticTable.slots.push({index,name,retry:second??null,id:item?.id??null,normal,state,statusText:states[index],recovered:recovered??null,agreement:result.agreement});
      if(blocked||!name&&!second&&!states[index])continue;
      const reason=!item?'이름 일치 확인 필요':!headingVerified?'전법 목록 제목 확인 필요':'실제 습득 여부 확인 필요';
      rows.push(proposal(item,{name:item?.name??(name||second),engine:'tactic-table',normal,tacticSlot:index,tacticObservation:headingVerified&&!expanded?state:null,observedId:item?.id??null,
        agreement:result.agreement,choices:item?null:result.choices,ownership:state?'owned':'unknown',
        reason:normal?null:expanded?'펼친 전법 목록 · 상태 재확인':reason,checks:{name:Boolean(item),list:headingVerified&&!expanded,ownership:Boolean(state)&&!expanded}}));
    }
    return {kind:expanded?'tactic-detail':'tactic-list',raw:names.join('\n'),rows,blocked:null};
  }

  async function recognize(bitmap, file, cycle, meter, ensureWorker) {
    if(!meter.viewportChecked) {
      meter.inputOrientation=bitmap.width>=bitmap.height?'landscape':'portrait';
      meter.viewportChecked=true;
      const padded=OCRLayout.paddedViewport(bitmap);
      const viewport=padded??(meter.inputOrientation==='portrait'?OCRLayout.portraitViewport(bitmap):null);
      meter.viewportSource=padded?'near-black-padding':viewport?'legacy-portrait-band':null;
      meter.viewport=viewport;
      if(viewport) {
        meter.contentOrientation=viewport[2]>=viewport[3]?'landscape':'portrait';
        const game=await createImageBitmap(bitmap,...viewport);
        try {return await recognize(game,file,cycle,meter,ensureWorker);}
        finally {game.close();}
      }
    }
    meter.contentOrientation=bitmap.width>=bitmap.height?'landscape':'portrait';
    meter.portrait=meter.contentOrientation==='portrait';
    const started=performance.now();
    const forced=file.override;
    const generalLayoutAllowed=!forced||forced==='general-list';
    let grid=generalLayoutAllowed&&!meter.portrait?OCRLayout.grid(bitmap,meter.viewportSource==='legacy-portrait-band'):null;
    const candidate=generalLayoutAllowed&&!grid?(meter.portrait?OCRLayout.portraitCards(bitmap):null)??OCRLayout.inferredGrid(bitmap) ??
      (meter.portrait?OCRLayout.portraitGrid(bitmap):null):null;
    let rosterListed=false, ordinaryRoster=false;
    if(candidate||grid) {
      await ensureWorker();
      const header=await read(worker,canvas(bitmap,candidate?.nativePortrait?[.02,.054,.25,.042]:[.015,0,.24,.086],2.0),7,meter);
      if(cycle!==generation)return;
      const heading=clean(header.text).replace(/^[^가-힣]+|[^가-힣]+$/g,'');
      const blocked=blockedRoster(header.text);
      if(candidate&&!blocked)grid=candidate;
      rosterListed=Boolean(grid&&!blocked&&(forced==='general-list'||/^(?:보유장수|내장수|장수|장수목록)$/.test(heading)));
      const footer=rosterListed&&(!meter.portrait||grid.nativePortrait)?await read(worker,canvas(bitmap,
        grid.nativePortrait?[.36,.945,.39,.05]:[.64,.903,.26,.09],2),11,meter):null;
      if(cycle!==generation)return;
      const capacity=/\d{1,3}\s*\/\s*\d{2,3}/.test(footer?.text??'');
      let activeBadges=[];
      if(!forced&&rosterListed&&!meter.portrait&&!capacity&&grid.rows.length>=2&&!grid.adaptive){
        const step=grid.pitch*bitmap.width;
        const badgeRegions=grid.rows.flatMap(end=>[0,3,6].filter(col=>col<grid.columns).map(col=>[
          (grid.left+grid.pitch*(col+.14))*bitmap.width,end*bitmap.height-step*.85,step*.69,step*.27]));
        activeBadges=await readCells(bitmap,badgeRegions,meter,true);
      }
      if(cycle!==generation)return;
      const matchingBadges=activeBadges.filter(text=>/출전\s*중|임명\s*중|징병[^\n]{0,24}\d{1,2}:\d{2}/.test(text)).length;
      ordinaryRoster=Boolean(!forced&&rosterListed&&!grid.inferred&&(!meter.portrait||grid.nativePortrait&&/장수/.test(footer?.text??''))&&(capacity||matchingBadges>=2));
      meter.roster={header:header.text,footer:footer?.text,listed:rosterListed,ordinaryRoster,blocked,activeBadges,matchingBadges};
    }
    meter.classification=performance.now()-started;
    meter.layout={detected:Boolean(grid),inferred:Boolean(grid?.inferred),reason:grid?(grid.inferred?'measured-gutters-and-row-bands':grid.portrait?'portrait-card-boundaries-and-owned-header':'repeating-card-boundaries'):candidate?'portrait-grid-without-owned-header':meter.portrait?'portrait-no-letterbox-or-grid':forced&&forced!=='general-list'?'user-override':'landscape-card-boundaries-not-aligned',rows:grid?.rows??[],columns:grid?.columns??0,left:grid?.left??null,pitch:grid?.pitch??null,cards:grid?grid.rows.length*grid.columns-(grid.empty?.filter(Boolean).length??0):0};
    meter.paddleStatus=grid?'eligible':'skipped';
    if(!grid)meter.paddleReason=meter.layout.reason;
    if(grid?.adaptive)meter.layout.bounds=grid.bounds;
    const boxes=(box,zoom,mode)=>read(worker,canvas(bitmap,box,zoom),mode,meter);
    if (grid) {
      const start=performance.now();
      let preferred=null;
      try {preferred=await recognizeNames(bitmap,grid,meter);}
      catch(error) {meter.paddleStatus='failed';meter.paddleFallback=error.message;meter.paddle=performance.now()-start;}
      if(cycle!==generation)return;
      const proposed=preferred?.rows??[];
      const factions=await identifyFactions(bitmap,grid,meter);
      if(cycle!==generation)return;
      const unread=proposed.filter(row=>!row.id&&!row.dbMissing&&!row.checks?.name&&row.spot);
      if(unread.length){
        const regions=unread.map(({spot})=>{
          const pitch=grid.pitch*bitmap.width;
          return [(grid.left+grid.pitch*(spot.column+.43))*bitmap.width,
            spot.end*bitmap.height-pitch*.148,pitch*.46,pitch*.103];
        });
        try{
          const alternate=await paddleRead(bitmap,{regions},meter);
          if(cycle!==generation)return;
          meter.tightNameRetry=alternate.results;
          for(const [i,value] of alternate.results.entries()){
            const row=unread[i], faction=factions.get(slotKey(row));
            const text=clean(value.text).replace(/[^가-힣a-z0-9]/g,'');
            const items=docRows('general-list').filter(g=>clean(g.name)===text&&g.faction===faction&&!variantChoices(g,docRows('general-list')).length);
            if(items.length===1&&paddleNameTrusted(value.confidence))
              Object.assign(row,{id:items[0].id,name:items[0].name,choices:null,confidence:value.confidence,checks:{name:true,confidence:true,variant:true},reason:null});
          }
        }catch(error){meter.tightNameError=error.message;}
        for(const row of unread.filter(r=>!r.id).slice(0,4)){
          const focused=await read(worker,focusedNameCanvas(bitmap,grid,row.spot),7,meter,true);
          if(cycle!==generation)return;
          const label=clean(focused.text).replace(/[^가-힣a-z0-9]/g,'');
          const item=docRows('general-list').find(g=>clean(g.name)===label&&g.faction===factions.get(slotKey(row)));
          (meter.focusedNameRetry??=[]).push({slot:slotKey(row),text:focused.text,match:item?.name??null});
          if(item&&!variantChoices(item,docRows('general-list')).length)
            Object.assign(row,{id:item.id,name:item.name,choices:null,engine:'tesseract-focus',checks:{name:true,confidence:true,variant:true},reason:null});
        }
      }
      for(const row of proposed)qualifyGeneral(row,factions.get(slotKey(row)),ordinaryRoster);
      const slots=grid.rows.length*grid.columns;
      const accepted=trustedSlots(proposed);
      grid.empty?.forEach((empty,i)=>{
        if(empty)accepted.add(grid.rows[Math.floor(i/grid.columns)]+'|'+(i%grid.columns));
      });
      meter.gridAutomatic=proposed.filter(row=>row.normal).length;
      meter.gridSupplement=slots-accepted.size;
      if(accepted.size===slots)
        return {kind:'general-list',...preferred,slots};
      const layout=OCRLayout.atlas(bitmap,grid,accepted);
      meter.preprocess=performance.now()-start-(meter.paddle??0);
      await ensureWorker();
      const data=await read(worker,layout.canvas,11,meter);
      if(cycle!==generation)return;
      const time=performance.now();
      const recovered=parseLines(data,'general-list',bitmap,layout,meter);
      meter.nameFallbackSlots=recovered.map(row=>({slot:slotKey(row),name:row.name,confidence:row.confidence??null,observation:row.observation??null}));
      for(const row of recovered) {
        const previous=proposed.find(other=>slotKey(other)===slotKey(row));
        const conflict=previous?.id&&row.id&&previous.id!==row.id;
        row.specialMarker=previous?.specialMarker||hasUsageMarker(bitmap,grid,row.spot);
        qualifyGeneral(row,factions.get(slotKey(row)),ordinaryRoster);
        if(conflict){row.normal=false;row.reason='두 OCR 엔진의 장수명이 다름';}
      }
      const bySlot=new Map(proposed.map(row=>[slotKey(row),row]));
      meter.nameFallbackSlots=recovered.map(row=>({slot:slotKey(row),name:row.name,confidence:row.confidence??null,observation:row.observation??null}));
      for(const row of recovered) {
        const key=slotKey(row);
        if(!accepted.has(key)&&!bySlot.get(key)?.dbMissing&&(!bySlot.get(key)?.id||row.normal||row.reason==='두 OCR 엔진의 장수명이 다름'))bySlot.set(key,row);
      }
      const rows=[...bySlot.values()];
      meter.match=performance.now()-time;
      if(rows.some(r=>r.id||r.choices))return {kind:'general-list',rows,raw:[preferred?.raw,data.text].filter(Boolean).join('\n'),slots:grid.rows.length*grid.columns};
    }
    await ensureWorker();
    const ratio=bitmap.width/bitmap.height;
    if(!grid&&(!forced||forced==='tactic-list')&&(meter.portrait||ratio>1.7&&ratio<2.23)) {
      const start=performance.now();
      const table=meter.portrait?OCRLayout.portraitTacticTable(bitmap):OCRLayout.tacticTable(bitmap);
      meter.tableGeometry=performance.now()-start;
      if(table) {
        const result=await readTacticTable(bitmap,table,meter,cycle);
        if(cycle!==generation)return;
        if(result)return result;
      }
    }
    if ((!forced||forced==='general-detail') && ratio>1.55&&ratio<2.06) {
      const signature=await boxes([.480,.615,.192,.059],3,7);
      if (cycle!==generation) return;
      const signatures=matches(signature.text,catalog.unique_tactics ?? []);
      const linked=docRows('general-detail').filter(g=>signatures.some(t=>t.id===g.unique_tactic_id));
      if (linked.length===1) {
        if (cycle!==generation) return;
        return {kind:'general-detail',raw:signature.text,rows:[proposal(linked[0],{
          reason:'상세 화면 · 실제 보유 여부 확인',engine:'tesseract',ownershipEvidence:'상세 화면만으로 보유 여부 미확인'
        })]};
      }
    }
    if (cycle!==generation) return;
    if ((!forced||forced==='tactic-detail') && ratio>1.30&&ratio<2.25) {
      const panel=await boxes([.046,.064,.81,.30],1.55,11);
      if (cycle!==generation) return;
      if (forced==='tactic-detail'||/훈련\s*조건|전승\s*출처|전법\s*(?:유형|등급|전승)/.test(panel.text)) {
        const records=docRows('tactic-detail');
        const lines=new Set(panel.text.split(/\n/).map(clean));
        let exact=records.filter(t=>lines.has(clean(t.name)));
        if(exact.length!==1) {
          const title=await boxes([.065,.075,.204,.138],3.0,11);
          if(cycle!==generation)return;
          const named=matches(title.text,records);
          if(named.length)exact=named;
        }
        const rows=detailRows(exact);
        return {kind:'tactic-detail',raw:panel.text,rows};
      }
    }
    const preprocess=performance.now();
    const cropped=canvas(bitmap,forced==='general-list'?[.141,.097,.718,.81]:undefined,Math.min(1.6,1350/bitmap.width));
    meter.preprocess=(meter.preprocess ?? 0)+performance.now()-preprocess;
    let data=await read(worker,cropped,11,meter);
    const ownedRoster=ownedGeneralTitle(data.text)&&!otherRoster(data.text)&&!tacticEvidence(data.text)&&! /병종\s*적성/.test(data.text);
    const rosterProof=null;
    const lookedLikeTactics=matches(data.text,docRows('tactic-list')).length>=2
      && matches(data.text,docRows('general-list')).length===0;
    if (cycle!==generation) return;
    if (!meter.portrait&&(!forced||forced==='tactic-list') && lookedLikeTactics && !tacticEvidence(data.text)) {
      data=await boxes(undefined,1.3,6);
    }
    if (cycle!==generation) return;
    const time=performance.now();
    if (!forced&&/병종\s*적성/.test(data.text)) {
      const signatures=matches(data.text,catalog.unique_tactics??[]);
      const generals=docRows('general-detail').filter(g=>signatures.some(t=>t.id===g.unique_tactic_id));
      return {kind:'general-detail',raw:data.text,rows:generals.length===1?[proposal(generals[0],{reason:'상세 화면 · 실제 보유 여부 확인'})]:[]};
    }
    let kind=forced ?? '';
    const tacticCount=matches(data.text,docRows('tactic-list')).length;
    if(!kind&&tacticCount>=2&&/보유\s*전법|전법\s*목록|배치\s*가능/.test(data.text)) {
      kind='tactic-list';
      meter.screenReason='tactic-list-heading-and-multiple-names';
    } else if (tacticEvidence(data.text)) kind='tactic-detail';
    else if (!kind && (lookedLikeTactics||/보유\s*전법|습득\s*완료|미\s*습득|잠금/.test(data.text))&&tacticCount)
      kind='tactic-list';
    else if (!kind && (ownedRoster||/출전\s*중|임명\s*중/.test(data.text))) kind='general-list';
    let rows=[];
    if (kind==='tactic-detail') {
      const records=docRows(kind);
      rows=detailRows(data.text.split(/\n/).flatMap(line=>records.filter(t=>clean(t.name)===clean(line))));
    } else if (kind==='general-list') {
      rows=parseLines(data,kind,bitmap,null,meter,rosterProof);
      for(const row of rows)qualifyGeneral(row,null,false);
    }
    meter.match=performance.now()-time;
    return {kind:kind||'unsupported',rows,raw:data.text};
  }
  const validHash = value => /^[a-f0-9]{64}$/.test(value);
  function message(text) {el('ocr-message').textContent=text;}
  const details = () => files.filter(f=>f.status==='done'&&f.kind==='tactic-detail');
  const pending = item => Boolean(userInventory().cards[item.id]?.pendingOwnership);
  const existing = (kind,item) => generalKind(kind)
    ? getEffectiveOwnedGenerals().includes(item.name) : ownsTactic(item.name);
  const aliases = (kind,id) => docRows(kind).find(r=>r.id===id);
  function table() {
    const accurate=new Map(), uncertain=[], accepted=new Map();
    const occurrences=new Map();
    let repeated=0;
    for (const f of files) {
      if (f.status!=='done'||f.excluded||f.blocked||f.kind==='tactic-detail'||f.kind==='general-detail'||f.kind==='unsupported') continue;
      for (const r of f.rows) {
        if (r.id) occurrences.set(r.id,[...(occurrences.get(r.id)??[]),f.index]);
        if (r.normal && r.id) {
          if (accurate.has(r.id)) repeated++;
          else accurate.set(r.id,{f,r});
        } else uncertain.push({f,r});
      }
    }
    for (const item of accurate.values()) accepted.set(item.r.id,item);
    for (const item of uncertain) if (item.r.include&&item.r.id) {
      if(accepted.has(item.r.id))repeated++;
      else accepted.set(item.r.id,item);
    }
    for (const [id,value] of manual) {
      if (!accepted.has(id)) accepted.set(id,value);
      else repeated++;
    }
    return {accurate,uncertain,accepted,repeated,occurrences};
  }
  function snapshotStats() {
    const rows=table();
    let existingDuplicates=0,newG=0,newT=0,updates=0,pendingG=0;
    for (const {f,r} of rows.accepted.values()) {
      const item=aliases(f.kind,r.id);
      if (!item) continue;
      if (f.file&&generalKind(f.kind)&&!existing(f.kind,item)) {if(pending(item))existingDuplicates++;else pendingG++;}
      else if (existing(f.kind,item)) {
        if (r.rank!==''||r.awake!==''||r.level!==''||r.count!==''||r.tacticObservation) updates++;
        else existingDuplicates++;
      } else if (generalKind(f.kind)) newG++;
      else newT++;
    }
    return {...rows,existingDuplicates,newG,newT,updates,pendingG};
  }
  function controls() {
    const finished=files.filter(f=>['done','committed','duplicate','failed'].includes(f.status)).length;
    const pct=files.length?Math.min(100,Math.floor(100*(finished+detailProgress)/files.length)):0;
    el('ocr-filecount').hidden=!files.length;
    el('ocr-filecount').textContent=files.length?`${files.length}장 첨부 · ${pct}%`:'사진은 외부 서버로 전송되지 않습니다.';
    el('ocr-done').textContent=`${finished}/${files.length}장 처리`;
    el('ocr-run').disabled=running||!catalog||!files.some(f=>f.status==='pending');
    el('ocr-retry').hidden=running||!files.some(f=>f.status==='failed'&&validHash(f.hash));
    el('ocr-cancel').hidden=!running;
    el('member-screenshot').disabled=running;
    el('ocr-undo').disabled=running||!undo;
    el('ocr-meter').hidden=!running;
    el('ocr-meter').value=pct/100;
  }
  async function addFiles(list) {
    if (running||!list.length) return;
    el('ocr-confirm-list').checked=false;
    running=true;controls();
    const cycle=++generation;
    try {
      for (const file of list) {
        if (cycle!==generation) return;
        const f={file,index:files.length+1,status:'pending',kind:'unsupported',rows:[],raw:''};
        const begin=performance.now();
        try {
          if (file.size>32*1024*1024) throw new Error('32MB 이하 이미지를 사용하세요.');
          const digest=await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
          if (cycle!==generation) return;
          f.hash=Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('');
          if (files.some(other=>other.hash===f.hash)) {f.status='duplicate';f.duplicate='이번 첨부와 동일';}
          else if (state.ocrHashes?.includes(f.hash)) {f.status='duplicate';f.duplicate='이미 등록된 이미지';}
        } catch(error) {f.status='failed';f.error=error.message;}
        timing.images.push({number:f.index,hash:performance.now()-begin});
        files.push(f);
      }
    } finally {if (cycle===generation) {running=false;draw();}}
  }
  async function run(retry) {
    if (running||!catalog) return;
    const queue=files.filter(f=>retry?f.status==='failed'&&validHash(f.hash):f.status==='pending');
    if (!queue.length) return;
    el('ocr-confirm-list').checked=false;
    running=true;
    const cycle=++generation, batch={images:queue.length,reused:Boolean(worker)}, begin=performance.now();
    timing.batches.push(batch);
    controls();
    try {
      const ensureWorker=async()=>{
        if(worker)return;
      el('ocr-progress').textContent='OCR 엔진 및 언어 모델 준비 중…';
      const scriptStart=performance.now();
      await loadEngine();
      batch.engine=performance.now()-scriptStart;
      if (cycle!==generation) throw new Error('인식 취소');
      if (!worker) {
        const start=performance.now();
        const session=await startWorker(batch);
        batch.worker=performance.now()-start;
        if (cycle!==generation) {await session.terminate();throw new Error('인식 취소');}
        worker=session;
      }
      };
      for (const f of queue) {
        if (cycle!==generation) return;
        activity={f,cycle};
        f.status='reading';detailProgress=0;
        el('ocr-progress').textContent=`이미지 ${f.index}/${files.length} 처리 중 · ${((performance.now()-begin)/1000).toFixed(1)}초`;
        const meter={number:f.index}, began=performance.now();
        timing.images.push(meter);
        let bitmap;
        try {
          bitmap=await createImageBitmap(f.file);
          meter.decode=performance.now()-began; f.resolution={width:bitmap.width,height:bitmap.height};
          if (cycle!==generation) return;
          if (bitmap.width*bitmap.height>24000000) throw new Error('2,400만 픽셀 이하 이미지를 사용하세요.');
          const result=await recognize(bitmap,f,cycle,meter,ensureWorker);
          if (cycle!==generation||!result) return;
          Object.assign(f,result,{status:'done',meter});
        } catch(error) {
          if (cycle!==generation) return;
          f.status='failed';f.meter=meter;f.error=error.message||'이미지 처리 실패';
        } finally {bitmap?.close();meter.total=performance.now()-began;}
        detailProgress=0;controls();
      }
      el('ocr-progress').textContent='인식 완료 · '+((performance.now()-begin)/1000).toFixed(1)+'초';
    } catch(error) {
      if (cycle===generation) el('ocr-progress').textContent='OCR을 시작할 수 없습니다. ocr_vendor 폴더의 Worker, WASM, 언어 파일과 연결을 확인하세요. '+error.message;
    } finally {
      batch.total=performance.now()-begin;
      if (cycle===generation) {
        activity=null;running=false;detailProgress=0;
        const start=performance.now();draw();batch.render=performance.now()-start;
      }
    }
  }
  async function startWorker(batch) {
    const start=performance.now();
    let timeoutId;
    const initialization=Tesseract.createWorker('kor+eng',1,{
      workerPath:path('worker.min.js'),corePath:path('tesseract-core-lstm.wasm.js'),langPath:base.href,workerBlobURL:false,
      logger:event=>{
        if (event.status!=='recognizing text') batch[event.status]=performance.now()-start;
        if (!activity||activity.cycle!==generation||event.status!=='recognizing text') return;
        detailProgress=(event.progress??0)*.95;controls();
      }
    });
    try {
      return await Promise.race([initialization,new Promise((_,reject)=>{
        timeoutId=setTimeout(()=>reject(new Error('엔진 준비 시간이 초과되었습니다.')),30000);
      })]);
    } catch(error) {
      void initialization.then(session=>session.terminate(),()=>{});
      throw error;
    } finally {clearTimeout(timeoutId);}
  }
  function cancel() {
    generation++;running=false;activity=null;detailProgress=0;
    for (const f of files) if (f.status==='reading') f.status='pending';
    void stopWorker();
    stopPaddle();
    draw();
    el('ocr-progress').textContent='처리 중지 · 완료된 결과를 유지했습니다.';
  }
  function sourceLine(f,spot) {
    return `<details data-preview="${f.index}" ${spot ? `data-column="${spot.column}" data-end="${spot.end}" data-left="${spot.left}" data-pitch="${spot.pitch}"`:''}><summary>이미지 ${f.index} 원본${spot?' 카드':''}</summary><img alt="검토용 원본 이미지"></details>`;
  }
  function reviewChoices(kind,row) {
    if(row.choices||row.id)return row.choices;
    const text=clean(row.name??'').replace(/[^가-힣]/g,'');
    if(text.length<2||text.length>8)return null;
    const close=(a,b)=>{
      if(Math.abs(a.length-b.length)>1)return false;
      if(a.length===b.length)return [...a].filter((letter,i)=>letter!==b[i]).length===1;
      if(a.length<b.length)[a,b]=[b,a];
      return [...a].some((_,i)=>a.slice(0,i)+a.slice(i+1)===b);
    };
    const choices=docRows(kind).filter(item=>close(text,clean(item.name)));
    return choices.length&&choices.length<=4?choices:null;
  }
  function candidate(f,r,i,indexes=[]) {
    const item=aliases(f.kind,r.id), general=generalKind(f.kind);
    const choices=reviewChoices(f.kind,r);
    const suggested=docRows(f.kind).filter(g=>!general||!r.faction||g.faction===r.faction);
    const kindLabel=clean(r.name)==='제갈량'?'일반·SP 구분 필요':r.reason;
    return `<div class="candidate" data-candidate="${i}">
      ${item?'<input type="checkbox" data-select-row aria-label="'+esc(item.name)+' 확인" '+(r.include?'checked':'')+'>':'<span aria-label="별도 검증 대상">검토</span>'}
      <div><b>${esc(item?.name ?? r.name)}</b> <small>${general?'장수':'전법'} · ${esc(kindLabel)}${indexes.filter(n=>n===f.index).length>1?' · 같은 이미지 반복, 수량 확인':indexes.some(n=>n!==f.index)?' · 다른 이미지와 겹침':''}</small>
      ${choices?`<select data-choice aria-label="이름 후보 선택"><option value="">정확한 이름 선택</option>${choices.map(c=>option(c.id,c.name,r.id)).join('')}</select>`:''}
      <details class="candidate-tools"><summary>이름 수정</summary>
        <label>이름·DB 검색 <input data-name list="ocr-db-${i}" placeholder="기준 DB 이름" value="${esc(item?.name ?? '')}"></label>
        <datalist id="ocr-db-${i}">${suggested.map(g=>'<option value="'+esc(g.name)+'">').join('')}</datalist>
        <button type="button" data-save-name>수정 적용</button><small data-name-result aria-live="polite"></small>
        ${r.levelHint?`<label>레벨 <input data-value="level" inputmode="numeric" value="${esc(r.level)}" placeholder="인식 ${esc(r.levelHint)} · 확인 필요"></label>`:''}
        ${general&&r.rankHint!=null?`<label>진급 <input data-value="rank" inputmode="numeric" value="${esc(r.rank)}" placeholder="표식 후보 ${r.rankHint} · 확인 필요"></label>`:''}
        ${general&&r.awakeHint?`<label>각성 <select data-value="awake">${option('','표식 후보 · 확인 필요',r.awake)}${option('true','각성 완료',r.awake)}${option('false','미각성',r.awake)}</select></label>`:''}
        ${general&&r.spot?`<label>확인된 전체 카드 수 <input data-value="count" inputmode="numeric" value="${esc(r.count)}" placeholder="미확인 유지"></label>`:''}
        ${sourceLine(f,r.spot)}</details></div>
    </div>`;
  }
  function draw() {
    const stats=snapshotStats();
    document.querySelectorAll('#ocr-files img[data-url], #ocr-sources img[data-url]').forEach(img=>URL.revokeObjectURL(img.dataset.url));
    el('ocr-generals').textContent=[...stats.accurate.values()].filter(({f})=>generalKind(f.kind)).length+'종';
    el('ocr-tactics').textContent=[...stats.accurate.values()].filter(({f})=>!generalKind(f.kind)).length+'종';
    const fileDuplicates=files.filter(f=>f.status==='duplicate');
    el('ocr-duplicates').textContent=`중복 ${fileDuplicates.length+stats.repeated+stats.existingDuplicates}건 자동 제외${fileDuplicates.length?` · 동일 파일 ${fileDuplicates.length}`:''}${stats.repeated?` · 같은 인식 후보 ${stats.repeated}`:''}${stats.existingDuplicates?` · 기존 보유 ${stats.existingDuplicates}`:''}`;
    el('ocr-normal').hidden=!stats.accurate.size;
    if (el('ocr-normal').open) showNormal(stats);
    else el('ocr-normal-items').replaceChildren();
    const problems=files.filter(f=>f.status==='failed'||f.status==='done'&&(f.kind==='unsupported'||(f.kind!=='tactic-detail'&&!f.rows.length)));
    el('ocr-candidate-count').textContent=`인식 후보 확인 · ${stats.uncertain.length+problems.length}건`;
    el('ocr-candidate-count').parentElement.hidden=!stats.uncertain.length&&!problems.length;
    el('ocr-all').disabled=!stats.uncertain.some(({r})=>r.id&&r.ownership!=='unknown'&&r.tacticSlot==null&&!r.reason?.includes('이용 유형'));
    el('ocr-sources').innerHTML=files.filter(f=>f.status==='done'&&(f.blocked||f.rows.length&&['general-list','tactic-list'].includes(f.kind)))
      .map(f=>`<div><label><input type="checkbox" data-source="${f.index}" ${f.excluded||f.blocked?'':'checked'} ${f.blocked?'disabled':''}> 이미지 ${f.index} · ${esc(f.file.name)} · ${esc(f.blocked?'등록 제외 ('+f.blocked+')':f.excluded?'사용자 제외':'등록 대상')}</label>
        ${sourceLine(f)}</div>`).join('');
    const indexed=stats.uncertain.map(({f,r},i)=>({f,r,i}));
    const reviews=(rows,label)=>rows.length?'<h4>'+label+'</h4>'+rows.map(({f,r,i})=>candidate(f,r,i,stats.occurrences.get(r.id))).join(''):'';
    const ownershipExceptions=indexed.filter(({r})=>r.checks?.name&&(!r.checks.ownership||r.specialMarker||r.reason?.includes('이용 유형')));
    el('ocr-files').innerHTML=reviews(indexed.filter(row=>!ownershipExceptions.includes(row)),'이름·진영 확인')+
      reviews(ownershipExceptions,'보유·습득 상태 확인')+
      problems.map(f=>`<div class="candidate"><div><b>이미지 ${f.index}</b><small>${esc(f.error ?? '화면 유형 또는 이름을 판별하지 못했습니다.')}</small>
        ${f.status==='done'?`<select data-kind="${f.index}" aria-label="이미지 ${f.index} 유형"><option value="">화면 유형 직접 선택</option>${Object.entries(kinds).map(([key,label])=>option(key,label,'')).join('')}</select>`:''}
        ${sourceLine(f)}</div></div>`).join('')+
      details().map(f=>`<details><summary>이미지 ${f.index} · 전법 상세 검증 자료</summary><p>${esc(f.rows.map(r=>r.name).join(', ')||'이름 미확인')}</p><button data-evidence="${f.index}">검증 후보 저장</button>${sourceLine(f)}</details>`).join('');
    renderSearch();
    renderPending();
    updatePreview(stats);
    controls();
  }
  const requiresListConfirmation=stats=>[...stats.accepted.values()].some(({f})=>Boolean(f.file));
  function permanentAllowed(item) {
    return !item.trial_only&&!item.research_only;
  }
  function pendingGenerals() {
    if(!catalog)return [];
    const owned=new Set(getEffectiveOwnedGenerals());
    return docRows('general-list').filter(item=>pending(item)&&!owned.has(item.name));
  }
  function renderPending() {
    const rows=pendingGenerals();
    el('ocr-pending').hidden=!rows.length;
    el('ocr-pending-count').textContent=rows.length+'종';
    const trials=trialCandidates();
    el('ocr-pending-rows').innerHTML=rows.map(item=>{
      const options=['<option value="">선택 안 함</option>'];
      if(permanentAllowed(item))options.push(option('영구','영구',''),option('등용','등용',''));
      if(trials.includes(item.name))options.push(option('체험','체험',''));
      options.push(option('미보유','미보유',''));
      return `<label class="row spread"><span>${esc(item.name)}</span><select data-pending-id="${esc(item.id)}" aria-label="${esc(item.name)} 보유 유형">${options.join('')}</select></label>`;
    }).join('');
    el('ocr-pending-save').disabled=!rows.length;
  }
  function confirmPending() {
    if(running)return;
    const items=new Map(pendingGenerals().map(item=>[item.id,item]));
    const choices=[...el('ocr-pending-rows').querySelectorAll('select')].filter(select=>select.value);
    if(!choices.length)return;
    const trials=trialCandidates();
    const valid=choices.every(select=>{
      const item=items.get(select.dataset.pendingId);
      return item&&(select.value==='미보유'||select.value==='체험'&&trials.includes(item.name)
        ||['영구','등용'].includes(select.value)&&permanentAllowed(item));
    });
    if(!valid){message('현재 서버에서 선택 가능한 보유 유형을 확인하세요.');return;}
    const beforeStorage=localStorage.getItem(STORAGE_KEY),before=structuredClone(tracked());
    for(const select of choices){
      const item=items.get(select.dataset.pendingId),type=select.value;
      const entry=userInventory().cards[item.id];
      delete entry.pendingOwnership;
      if(type==='미보유'){
        // Keep historical card metadata, but exclude the identity from current assets.
        V4Inventory.setGeneral(item,false);
        state.trialGenerals=state.trialGenerals.filter(name=>name!==item.name);
        continue;
      }
      if(type==='체험'){
        if(!state.trialGenerals.includes(item.name))state.trialGenerals.push(item.name);
        V4Inventory.setGeneral(item,false);
        entry.prior.status=type;
      }else{
        if(entry.copies?.length===0)entry.copies=null;
        Inventory.main(entry).status=type;
        V4Inventory.setGeneral(item,true);
      }
    }
    if(!saveState()){restoreTracked(before);message('보유 유형을 저장하지 못했습니다.');return;}
    rememberUndo(before,beforeStorage);
    V4Inventory.refresh();draw();
    message('보유 유형 확인 '+choices.length+'종');
  }
  function updatePreview(stats=snapshotStats()) {
    el('ocr-ready').textContent=`등록 예정 ${stats.newG+stats.newT+stats.updates+stats.pendingG}종 · 신규 장수 ${stats.newG} · 유형 미확정 장수 ${stats.pendingG} · 신규 전법 ${stats.newT} · 갱신 ${stats.updates}`;
    const needs=requiresListConfirmation(stats);
    el('ocr-confirm-list').closest('label').hidden=!needs;
    el('ocr-commit').disabled=running||!catalog||!stats.accepted.size||(needs&&!el('ocr-confirm-list').checked);
  }
  function observedState(row) {
    const seen=row.tacticObservation;
    return !seen?'':seen.trainingProgress<100?' · 훈련 '+seen.trainingProgress+'%':' · 배치 '+seen.remaining+'/1';
  }
  function showNormal(stats=table()) {
    el('ocr-normal-items').innerHTML=[...stats.accurate.values()].map(({f,r})=>`<div class="row spread match"><span>${esc(r.name)}${r.faction?' · '+esc(r.faction):''}${esc(observedState(r))} · 이미지 ${f.index}</span><button data-demote="${f.index}" data-id="${esc(r.id)}">검토</button></div>`).join('');
  }
  function renderSearch() {
    const query=clean(el('ocr-search').value);
    const records=query?docRows(searchKind).filter(item=>clean(item.name).includes(query)&&!manual.has(item.id)).slice(0,12):[];
    el('ocr-matches').innerHTML=records.map(item=>`<div class="row spread match"><span>${esc(item.name)}</span><button data-add="${esc(item.id)}">+ 추가</button></div>`).join('');
    el('ocr-added-count').textContent=manual.size+'종';
    el('ocr-added').innerHTML=[...manual.values()].map(({r})=>`<span class="chip">${esc(r.name)}<button data-remove="${esc(r.id)}" aria-label="${esc(r.name)} 제거">×</button></span>`).join('');
  }
  function apply(f,r) {
    const item=aliases(f.kind,r.id);
    if (!item || f.kind==='tactic-detail') throw new Error('기준 DB에서 등록할 항목을 선택하세요.');
    const isGeneral=generalKind(f.kind);
    const level=number(r.level,1,isGeneral?50:10), promoted=number(r.rank,0,isGeneral ? (V4Inventory.cap(item) ?? -1) : -1);
    if (r.level!==''&&level===null || r.rank!==''&&promoted===null) throw new Error(item.name+'의 레벨 또는 진급 범위를 확인하세요.');
    if (!isGeneral) {
      const previous=V4Inventory.tacticRow(item), count=number(r.count,1,item.equip_limit ?? 0);
      if (r.count!=='' && (count===null || count<tacticAssignments(item.name).length)) throw new Error(item.name+'의 장착 수량과 기존 편성을 확인하세요.');
      const observed=r.id===r.observedId?r.tacticObservation:null;
      const used=tacticAssignments(item.name).length;
      const safeProgress=observed&&!(used||previous.level>1||previous.trainingProgress===100)&&observed.trainingProgress<100
        ? Math.max(previous.trainingProgress??0,observed.trainingProgress) : observed?.trainingProgress===100?100:previous.trainingProgress??null;
      if(level!==null&&Number.isInteger(safeProgress)&&safeProgress<100)throw new Error('훈련 완료 전에는 전법 레벨을 변경할 수 없습니다.');
      userInventory().tactics[Army.key(item.name)]={...previous,learned:true,
        count:count ?? (previous.count===0?null:previous.count) ?? (observed?.trainingProgress===100?1:null),
        level:level ?? previous.level, trainingProgress:safeProgress,
        observedRemaining:observed?.remaining??previous.observedRemaining??null};
      V4Inventory.setTactic(item,true);
      return;
    }
    if(f.file&&!r.normal&&!existing(f.kind,item)){
      const entry=structuredClone(V4Inventory.entry(item));
      if(r.count!==''&&(number(r.count,1,10000)===null))throw new Error(item.name+'의 카드 수량을 확인하세요.');
      entry.pendingOwnership=true;
      userInventory().cards[item.id]=entry;
      return;
    }
    const trialOnly=getAllGenerals().find(g=>g.id===item.id)?.trialOnly;
    const isTrial=r.status==='체험'||trialOnly;
    if (isTrial && !trialCandidates().includes(item.name)) throw new Error(item.name+'은 이 서버의 체험 목록에 없습니다.');
    if (isTrial && (r.copy || r.count!=='' || r.status && r.status!=='체험')) throw new Error('체험 카드는 보유 카드 수량에 추가할 수 없습니다.');
    const saved=V4Inventory.entry(item);
    const row=structuredClone(saved);
    if (isTrial) {
      if (!state.trialGenerals.includes(item.name)) state.trialGenerals.push(item.name);
      if (state.ownedGenerals.includes(item.name)) return;
      row.prior.status='체험';
    } else {
      V4Inventory.setGeneral(item,true);
      if (row.copies?.length===0) row.copies=null;
    }
    if (r.count!=='') {
      const count=number(r.count,1,Number.MAX_SAFE_INTEGER);
      const old=row.copies?.length ?? 0;
      if (count===null || count<old || r.copy==='new') throw new Error(item.name+'의 총 수량 또는 적용 카드를 확인하세요. 기존 카드를 빼려면 카드 화면의 −를 사용하세요.');
      if (count-old>10000) throw new Error('한 번에 저장할 수 없는 수량입니다. 입력한 수량을 확인하세요.');
      (row.copies ??= []);
      while (row.copies.length<count) {
        row.copies.push({id:V4Inventory.copyId(),...Inventory.card(row.copies.length?{}:row.prior)});
        row.main ??= row.copies[0].id;
      }
    }
    let card=isTrial ? row.prior : Inventory.main(row);
    if (r.copy==='new') {
      if (!window.confirm(item.name+'의 동일 사진 중복이 아닌 실제 추가 카드 한 장을 등록할까요?')) throw new Error('추가 카드 확인이 취소되었습니다.');
      const newCard={id:V4Inventory.copyId(),...Inventory.card(row.copies?.length?{}:row.prior)};
      (row.copies ??= []).push(newCard);
      row.main ??= newCard.id;
      card=newCard;
    } else if (r.copy) {
      card=row.copies?.find(c=>c.id===r.copy);
      if (!card) throw new Error(item.name+'의 선택한 카드가 삭제되었습니다.');
    }
    if (level!==null) card.level=level;
    if (promoted!==null) card.promoted=promoted;
    if (r.awake!=='') card.awakened=r.awake==='true';
    if (r.status) card.status=r.status;
    delete row.pendingOwnership;
    userInventory().cards[item.id]=row;
  }
  const tracked = () => ({inventory:state.inventory,ownedGenerals:state.ownedGenerals,ownedTactics:state.ownedTactics,trialGenerals:state.trialGenerals,...(Object.hasOwn(state,'ocrHashes')?{ocrHashes:state.ocrHashes}:{})});
  const restoreTracked = snapshot => {
    if(!Object.hasOwn(snapshot,'ocrHashes'))delete state.ocrHashes;
    Object.assign(state,snapshot);
  };
  function rememberUndo(before,beforeStorage) {
    undo={before,beforeStorage,afterStorage:localStorage.getItem(STORAGE_KEY),after:JSON.stringify(tracked()),
      rows:files.map(f=>[f,f.rows.slice(),f.status]),manual:new Map(manual)};
  }
  function commit() {
    if (running) return;
    const stats=snapshotStats();
    if (!stats.accepted.size||(requiresListConfirmation(stats)&&!el('ocr-confirm-list').checked)) return;
    const beforeStorage=localStorage.getItem(STORAGE_KEY);
    const before=structuredClone(tracked()), selections=[...stats.accepted.values()];
    const successful=[], errors=[];
    let generals=0,tactics=0,updates=0,unchanged=0,pendingG=0;
    for (const {f,r} of selections) {
      const previous=structuredClone(tracked());
      try {
        const item=aliases(f.kind,r.id);
        if (!item) throw new Error('기준 DB에서 이름을 확인하세요.');
        const owned=existing(f.kind,item);
        if ((!owned&&!(f.file&&generalKind(f.kind)&&pending(item)))||r.rank!==''||r.awake!==''||r.level!==''||r.count!==''||r.tacticObservation) {
          apply(f,r);
          if (!owned) {if (generalKind(f.kind)) {if(f.file&&!r.normal)pendingG++;else generals++;} else tactics++;}
          else updates++;
        } else unchanged++;
        successful.push({f,r});
      } catch(error) {
        restoreTracked(previous);
        errors.push(r.name+' · '+error.message);
      }
    }
    if (!successful.length) {message('등록 실패 '+errors.length+'건 · '+errors.join(' / '));return;}
    // A partly reviewed image remains eligible after reload until all its rows are resolved.
    const ids=new Set(successful.map(({r})=>r.id));
    const hashes=files.filter(f=>f.status==='done'&&!f.excluded&&!f.blocked&&f.rows.length&&f.kind!=='tactic-detail'&&f.rows.every(r=>r.id&&ids.has(r.id))).map(f=>f.hash).filter(validHash);
    state.ocrHashes=[...new Set([...(before.ocrHashes??[]),...hashes])].slice(-500);
    if (!saveState()) {restoreTracked(before);message('등록 실패 · 브라우저에 저장할 수 없습니다.');return;}
    rememberUndo(before,beforeStorage);
    for (const f of files) {
      if (f.excluded||f.blocked||f.kind==='tactic-detail') continue;
      f.rows=f.rows.filter(r=>!ids.has(r.id));
      if (hashes.includes(f.hash)) f.status='committed';
    }
    for (const id of ids) manual.delete(id);
    V4Inventory.refresh();draw();
    message(`신규 장수 ${generals} · 유형 미확정 장수 ${pendingG} · 신규 전법 ${tactics} · 갱신 ${updates} · 중복 제외 ${unchanged+stats.repeated+files.filter(f=>f.status==='duplicate').length} · 실패 ${errors.length}${errors.length?' · '+errors.join(' / '):''}`);
  }
  function revert() {
    if (!undo||running) return;
    if (JSON.stringify(tracked())!==undo.after||localStorage.getItem(STORAGE_KEY)!==undo.afterStorage) {message('등록 후 보유 기록이 변경되었습니다. 현재 기록을 보존했습니다.');return;}
    try {
      if(undo.beforeStorage===null)localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY,undo.beforeStorage);
    } catch(error) {message('취소 결과를 저장하지 못했습니다.');return;}
    restoreTracked(undo.before);
    armyProposal=null;
    for (const [f,rows,status] of undo.rows) Object.assign(f,{rows,status});
    for (const [id,row] of undo.manual) manual.set(id,row);
    undo=null;el('ocr-confirm-list').checked=false;V4Inventory.refresh();draw();message('직전 일괄 등록을 취소했습니다.');
  }
  async function evidence(file) {
    if (running) return;
    let transcription=file.raw;
    if (worker) {
      let bitmap;
      try { running=true;controls();bitmap=await createImageBitmap(file.file);transcription=(await read(worker,canvas(bitmap,undefined,1.5),11,{})).text; }
      finally {bitmap?.close();running=false;controls();}
    }
    const data={kind:'관리자 검증 후보',image:file.index,sha256:file.hash,text:transcription,candidates:file.rows.map(r=>({id:r.id,name:r.name}))};
    const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'})), link=document.createElement('a');
    link.href=url;link.download='전법_검증후보.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  function preview(detail) {
    const f=files[Number(detail.dataset.preview)-1], img=detail.querySelector('img');
    if (!f||img.src||!detail.open) return;
    if (!detail.dataset.end||f.meter?.viewport) {img.src=img.dataset.url=URL.createObjectURL(f.file);return;}
    void createImageBitmap(f.file).then(bitmap=>{
      const crop=canvas(bitmap,[Number(detail.dataset.left)+Number(detail.dataset.column)*Number(detail.dataset.pitch),Math.max(0,Number(detail.dataset.end)-.33),Number(detail.dataset.pitch)*.96,.32],1);
      img.src=crop.toDataURL();bitmap.close();
    }).catch(()=>{img.src=img.dataset.url=URL.createObjectURL(f.file);});
  }
  function bind() {
    const drop=el('ocr-drop'), root=el('ocr-files');
    el('member-screenshot').onchange=e=>{void addFiles([...e.target.files]);e.target.value='';};
    drop.onclick=()=>el('member-screenshot').click();
    drop.ondragover=e=>e.preventDefault();
    drop.ondrop=e=>{e.preventDefault();void addFiles([...e.dataTransfer.files]);};
    el('ocr-run').onclick=()=>void run(false);
    el('ocr-retry').onclick=()=>void run(true);
    el('ocr-cancel').onclick=cancel;
    el('ocr-commit').onclick=commit;
    el('ocr-pending-save').onclick=confirmPending;
    el('ocr-pending-all').onclick=()=>{
      for(const select of el('ocr-pending-rows').querySelectorAll('select')){
        if(!select.value&&[...select.options].some(option=>option.value==='영구'))select.value='영구';
      }
    };
    el('ocr-confirm-list').onchange=()=>updatePreview();
    el('ocr-sources').onchange=e=>{
      const file=files[Number(e.target.dataset.source)-1];
      if(!file||file.blocked)return;
      file.excluded=!e.target.checked;
      for(const row of file.rows)row.include=false;
      el('ocr-confirm-list').checked=false;
      draw();
    };
    el('ocr-undo').onclick=revert;
    el('ocr-normal').ontoggle=e=>{if (e.target.open) showNormal();};
    el('ocr-normal-items').onclick=e=>{
      if (!e.target.dataset.demote) return;
      const f=files[Number(e.target.dataset.demote)-1], row=f?.rows.find(r=>r.id===e.target.dataset.id);
      if (row) {row.normal=false;row.reason='사용자 확인';draw();}
    };
    el('ocr-all').onclick=e=>{
      const selectable=table().uncertain.filter(({r})=>r.id&&r.ownership!=='unknown'&&r.tacticSlot==null&&!r.reason?.includes('이용 유형'));
      const select=!selectable.every(({r})=>r.include);
      for (const {r} of selectable) r.include=select;
      e.target.textContent=select?'전체 해제':'전체 선택';draw();
    };
    el('ocr-sources').addEventListener('toggle',e=>{if(e.target.matches('[data-preview]'))preview(e.target);},true);
    root.addEventListener('toggle',e=>{if (e.target.matches('[data-preview]')) preview(e.target);},true);
    root.onclick=e=>{if (e.target.dataset.evidence) void evidence(files[Number(e.target.dataset.evidence)-1]).catch(error=>message(error.message));};
    root.addEventListener('click',event=>{
      const button=event.target.closest('[data-save-name]');
      if(!button)return;
      const node=button.closest('[data-candidate]');
      const pair=table().uncertain[Number(node.dataset.candidate)];
      if(!pair)return;
      const {f,r}=pair, name=node.querySelector('[data-name]').value;
      const item=docRows(f.kind).find(row=>clean(row.name)===clean(name));
      if(!item){node.querySelector('[data-name-result]').textContent='기준 DB 레코드 없음 · 별도 검증 대상';return;}
      correctName(f,r,item);
    });
    function correctName(f,r,item) {
      const was=r.id, general=generalKind(f.kind);
      r.id=item.id;r.name=item.name;r.include=false;r.rank='';r.level='';r.awake='';r.count='';r.status='';r.dbMissing=false;
      const proven=general?r.checks?.list&&r.faction===item.faction&&r.ownership==='owned':
        r.checks?.list&&r.checks?.ownership&&r.tacticObservation&&(!was||was===item.id);
      if(!general&&proven)r.observedId=item.id;
      if(general&&proven&&!r.specialMarker&&!trialCandidates().includes(item.name)&&!['SP노식','40주년 여포'].includes(item.name))r.status='영구';
      r.normal=Boolean(proven&&(!general||r.status==='영구'));
      r.reason=r.normal?null:'이름 수정 완료 · 보유 또는 이용 유형 확인 필요';
      draw();message(r.normal?'이름 수정 완료 · 일괄 등록에 반영했습니다.':r.reason);
    }
    root.onchange=e=>{
      if (e.target.dataset.kind && e.target.value&&!running) {
        const f=files[Number(e.target.dataset.kind)-1];
        if(!f||f.blocked||f.excluded)return;
        f.override=e.target.value;f.status='pending';void run(false);return;
      }
      const node=e.target.closest('[data-candidate]');
      const pair=node&&table().uncertain[Number(node.dataset.candidate)];
      if (!pair) return;
      const {f,r}=pair;
      if (e.target.matches('[data-choice]')) {
        const item=aliases(f.kind,e.target.value);
        if(item)correctName(f,r,item);
        return;
      }
      if (e.target.matches('[data-select-row]')) {
        r.include=Boolean(r.id&&e.target.checked);
        if (!r.include) e.target.checked=false;
        if (!r.id) message('정확한 장수 유형 또는 이름을 먼저 선택하세요.');
      }
      if (e.target.dataset.value) r[e.target.dataset.value]=e.target.value.trim();
      updatePreview();
    };
    for (const [id,kind] of [['ocr-general','general-list'],['ocr-tactic','tactic-list']]) el(id).onclick=()=>{
      searchKind=kind;
      for (const key of ['ocr-general','ocr-tactic']) {el(key).classList.toggle('active',id===key);el(key).setAttribute('aria-pressed',String(id===key));}
      el('ocr-search').placeholder=(generalKind(kind)?'장수':'전법')+' 이름 검색';
      el('ocr-search').value='';renderSearch();el('ocr-search').focus();
    };
    el('ocr-search').oninput=renderSearch;
    el('ocr-matches').onclick=e=>{
      const item=aliases(searchKind,e.target.dataset.add);
      if (!item) return;
      manual.set(item.id,{f:{kind:searchKind},r:proposal(item,{include:true})});
      el('ocr-search').value='';renderSearch();updatePreview();el('ocr-search').focus();
    };
    el('ocr-added').onclick=e=>{
      if (e.target.dataset.remove) {manual.delete(e.target.dataset.remove);renderSearch();updatePreview();}
    };
    el('ocr-diagnostics').onclick=exportDiagnostics;
    draw();
  }
  const browserErrors=[];
  function logError(value) {
    browserErrors.push(String(value??'').slice(0,300));
    if(browserErrors.length>50)browserErrors.shift();
  }
  window.addEventListener('error',e=>logError(e.message));
  window.addEventListener('unhandledrejection',e=>logError(e.reason?.message??e.reason));
  function diagnostics() {
    const stats=table();
    return {version:'S1 Ver.2.2',registration:{eligible:stats.accepted.size,automatic:stats.accurate.size,review:stats.uncertain.length,duplicates:stats.repeated},timing:structuredClone(timing),browserErrors:[...browserErrors],images:files.map(f=>({
      index:f.index,resolution:f.resolution??null,screen:f.kind??null,status:f.status,blocked:f.blocked??null,excluded:Boolean(f.excluded), error:f.error??null,
      inspection:f.meter??null,screenReason:f.meter?.screenReason??(f.kind==='unsupported'?'화면 판별 근거 부족':f.meter?.layout?.detected?'카드 반복 경계 및 DB 이름':'화면별 문자 단서 또는 수동 지정'),
      eligible:[...stats.accepted.values()].filter(record=>record.f===f).length,
      hashDuplicate:f.status==='duplicate'?f.duplicate??'동일 이미지':null,
      items:f.rows.map(r=>({name:r.name,id:r.id||null,engine:r.engine??null,confidence:r.confidence??null,
        agreement:r.agreement??null,faction:r.faction??null,tacticObservation:r.tacticObservation??null,ownership:r.ownership??'unknown',ownershipEvidence:r.ownershipEvidence??null,automatic:r.normal,
        reason:r.reason??null,spot:r.spot??null,checks:r.checks??null,paddleConfidence:r.paddleConfidence??null,occurrences:r.id?stats.occurrences.get(r.id)??[]:[],
        selected:r.id?stats.accepted.get(r.id)?.r===r:false,optionalMissing:{level:r.levelHint==null||r.levelHint==='',rank:r.rankHint==null,awakened:r.awakeHint==null}}))
    }))};
  }
  function exportDiagnostics() {
    const url=URL.createObjectURL(new Blob([JSON.stringify(diagnostics(),null,2)],{type:'application/json'}));
    const download=document.createElement('a');
    download.href=url;download.download='samjeon-ocr-diagnostics.json';download.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  function clearTransient() {
    if(running)cancel();
    for(const img of document.querySelectorAll('#ocr-files img[data-url], #ocr-sources img[data-url]'))URL.revokeObjectURL(img.dataset.url);
    files.length=0;manual.clear();undo=null;el('ocr-confirm-list').checked=false;detailProgress=0;
    el('member-screenshot').value='';
    el('ocr-progress').textContent='';
    draw();
  }
  window.addEventListener('DOMContentLoaded',bind);
  window.addEventListener('lab-catalog-ready',draw);
  return {clearTransient,diagnostics,metrics:()=>structuredClone(timing),results:()=>files.map(({kind,status,rows,slots,index,raw})=>({kind,status,rows:structuredClone(rows),slots,index,raw}))};
})();
