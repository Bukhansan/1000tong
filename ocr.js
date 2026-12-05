'use strict';

const LocalOCR = (() => {
  const el = id => document.getElementById(id);
  const base = new URL('./ocr_vendor/',document.baseURI);
  const path = name => new URL(name,base).href;
  const files = [];
  const receipts = new Map();
  let resultTab = "general-list";
  const kinds = {'general-list':'보유 장수 목록','general-detail':'보유 장수 상세','tactic-list':'보유 전법 목록','tactic-detail':'전법 상세'};
  let worker, generation=0, running=false, detailProgress=0, undo, engine, activity;
  const generalKind = kind => kind.startsWith('general');
  const docRows = kind => generalKind(kind)
    ? (catalog?.generals ?? []).filter(g=>serverStatus(g.name)!=='unavailable')
    : kind==='tactic-detail' ? [...(catalog?.inherit_tactics ?? []),...(catalog?.unique_tactics ?? [])]
      : (catalog?.inherit_tactics ?? []).filter(t=>t.s1_available!==false);
  const clean = name => String(name).normalize('NFKC').replace(/\s/g,'').toLowerCase();
  const dbKey = name => clean(name??'').replace(/[^가-힣a-z0-9]/g,'');
  const rubbingText = text => /탁\s*본|탁\s*[·ㆍ-]\s*전법/.test(text??'');
  const realUsage = text => /등\s*용|체\s*험/.test(text??'');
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
  async function portraitRosterControls(bitmap,session,meter) {
    // Inventory navigation labels are separate from the title and card grid.
    const regions=[[.696,.062,.108,.024],[.036,.919,.072,.024],[.414,.919,.115,.024]];
    const labels=[];
    for(const region of regions)
      labels.push((await read(session,canvas(bitmap,region,3),7,meter,true)).text);
    const [points,filter,shop]=labels.map(clean);
    const negative=labels.some(text=>/장수\s*도감|미\s*보유|미\s*획득|모집\s*확률|미\s*등록/.test(text));
    return {labels,negative,verified:!negative&&/전법점수/.test(points)&&/선별/.test(filter)&&/외형상점/.test(shop)};
  }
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

        map.set(key,glyph&&color.faction&&glyph!==color.faction?'충돌':faction);
        return {index,text,confidence,glyph,color,faction,region:regions[index]};
      });
      return map;
    }catch(error){
      meter.factionError=error.message;
      return new Map();
    }finally{meter.factionMs=performance.now()-started;}
  }
  const noshikKey=name=>['노식','sp노식'].includes(clean(name??''));
  function noshikStars(bitmap,grid,spot) {
    if(!grid.nativePortrait||!spot||!Number.isFinite(spot.end))return null;
    const pitch=grid.pitch*bitmap.width;
    const left=(grid.left+grid.pitch*spot.column)*bitmap.width;
    const bottom=spot.end*bitmap.height;
    const slice=document.createElement('canvas');
    slice.width=140;slice.height=28;
    const ctx=slice.getContext('2d',{willReadFrequently:true});
    ctx.drawImage(bitmap,left+pitch*.27,bottom-pitch*.27,pitch*.69,pitch*.13,0,0,140,28);
    const pixels=ctx.getImageData(0,0,140,28).data;
    const runs=[];
    let start=-1;
    for(let x=0;x<=140;x++){
      let ink=0;
      if(x<140)for(let y=0;y<28;y++){
        const j=(y*140+x)*4,r=pixels[j],g=pixels[j+1],b=pixels[j+2];
        if(r>=145&&g>=47&&r>=g*1.06&&g>=b*1.25&&r-b>=55)ink++;
      }
      if(ink>=5&&start<0)start=x;
      if(ink<5&&start>=0){
        if(x-start>=4)runs.push([start,x]);
        start=-1;
      }
    }
    if(![4,5].includes(runs.length)||runs.some(([a,b])=>a<4||b>137||b-a<7||b-a>20))return null;
    const centers=runs.map(([a,b])=>(a+b)/2);
    const gaps=centers.slice(1).map((x,i)=>x-centers[i]);
    return centers[0]>=12&&centers[0]<=34&&gaps.every(gap=>gap>=17&&gap<=28)&&
      Math.max(...gaps)-Math.min(...gaps)<=5?runs.length:null;
  }
  function chooseNoshik(marker,stars) {
    return marker?'SP노식':stars===4?'노식':stars===5?'SP노식':null;
  }
  async function resolveNoshik(bitmap,grid,row,meter) {
    if(!noshikKey(row.name)||!row.checks?.name||!row.spot)return;
    const records=docRows('general-list').filter(g=>noshikKey(g.name));
    if(records.length!==2)return;
    const explicit=text=>/^(?:lv\.?)?\d{0,2}sp노식$/.test(clean(text??'').replace(/[^가-힣a-z0-9.]/g,''));
    let marker=row.checks.confidence===true&&(explicit(row.observation)||explicit(row.name));
    if(!marker&&grid.nativePortrait){
      const pitch=grid.pitch*bitmap.width,left=grid.left+grid.pitch*row.spot.column;
      const label=await read(worker,canvas(bitmap,
        [left+grid.pitch*.22,row.spot.end-pitch*.16/bitmap.height,grid.pitch*.72,pitch*.155/bitmap.height],4),7,meter);
      marker=label.confidence>=80&&explicit(label.text);
    }
    const stars=marker?null:noshikStars(bitmap,grid,row.spot);
    const item=records.find(g=>g.name===chooseNoshik(marker,stars)&&g.stars===(g.name==='노식'?4:5));
    (meter.noshik??=[]).push({slot:slotKey(row),marker,stars,resolved:item?.name??null});
    row.noshikEvidence={marker,stars};
    Object.assign(row,{id:item?.id??'',name:item?.name??'노식',choices:item?null:records,
      agreement:item?1:row.agreement,normal:false,reason:item?null:'SP 표기와 별 개수 확인 필요'});
    row.checks={...row.checks,variant:Boolean(item)};
  }
  function qualifyGeneral(row,faction,listed) {
    const variants=(row.choices??[]).filter(candidate=>candidate.faction===faction);
    if(!noshikKey(row.name)&&row.checks?.variant===false&&variants.length===1&&row.checks?.name){
      row.id=variants[0].id;row.name=variants[0].name;row.checks.variant=true;row.choices=null;
    }
    const item=aliases('general-list',row.id);
    row.faction=faction??null;
    row.ownership='unknown';
    row.ownershipEvidence=null;
    row.rankHint=null;
    row.checks={...row.checks,ownership:listed,list:listed,faction:Boolean(item&&(!faction||item.faction===faction))};
    row.agreement=item&&row.checks.name?1:row.agreement??0;
    row.normal=Boolean(item&&listed&&row.agreement>=.9&&row.checks.variant&&row.checks.faction);
    row.ownership=listed?'owned':'unknown';
    const uncertainType=item&&(row.usageConfirmed||(!permanentOnly(item)&&trialCandidates().includes(item.name)));
    if(row.normal&&uncertainType){row.normal=false;row.reason='체험·등용 여부 확인 필요';}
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
  function portraitUsageLabel(bitmap,grid,spot) {
    if(!grid.nativePortrait)return null;
    const pitch=grid.pitch*bitmap.width;
    const x=(grid.left+grid.pitch*spot.column)*bitmap.width;
    const y=spot.end*bitmap.height-pitch*1.4;
    if(y<0||x+pitch>bitmap.width)return null;
    const output=document.createElement('canvas');
    output.width=188;output.height=110;
    const ctx=output.getContext('2d',{willReadFrequently:true});
    ctx.fillStyle='#fff';ctx.fillRect(0,0,188,110);
    const glyphs=[];
    // Lay out the two vertical glyphs as a horizontal word for the Korean reader.
    for(let i=0;i<2;i++){
      const left=14+i*80;
      ctx.drawImage(bitmap,x+pitch*.79,y+pitch*(.345+i*.128),pitch*.16,pitch*.12,left,16,74,68);
      const glyph=ctx.getImageData(left,16,74,68);
      let ink=0;
      for(let k=0;k<glyph.data.length;k+=4){
        const [r,g,b]=glyph.data.subarray(k,k+3);
        const gold=r>=185&&g>=96&&r-g>=22&&g-b>=22;
        if(gold)ink++;
        glyph.data.fill(gold?0:255,k,k+3);
      }
      glyphs.push(ink/(74*68));
      ctx.putImageData(glyph,left,16);
    }
    return glyphs.every(coverage=>coverage>=.08&&coverage<=.55)?output:null;
  }
  async function verifyUsageMarker(bitmap,grid,row,meter) {
    if(!row.spot||!row.checks?.name)return;
    const vertical=portraitUsageLabel(bitmap,grid,row.spot);
    if(vertical){
      const badge=await read(worker,vertical,7,meter,true);
      const text=clean(badge.text);
      const usage=/^(등용|체험)$/.test(text)?text:null;
      // If the bottom glyph is partly covered, hold only the matching badge
      // reading for review. A partial reading never supplies a saved type.
      row.usageConfirmed=Boolean(usage||/^등[운오요]$/.test(text));
      row.usageHint=usage;
      (meter.usageBadges??=[]).push({slot:slotKey(row),name:row.name,text:badge.text,review:row.usageConfirmed,type:usage});
      if(row.usageConfirmed)return;
    }
    if(!row.specialMarker)return;
    const pitch=grid.pitch*bitmap.width;
    const x=grid.left+grid.pitch*row.spot.column;
    const y=row.spot.end-pitch*1.4/bitmap.height;
    if(y<0)return;
    const badge=await read(worker,canvas(bitmap,
      [x+grid.pitch*.72,y+pitch*.27/bitmap.height,grid.pitch*.24,pitch*.37/bitmap.height],5),11,meter,true);
    row.usageConfirmed=realUsage(badge.text);
    row.usageHint=badge.text.match(/등\s*용|체\s*험/)?.[0].replace(/\s/g,'')??null;
  }
  function focusedNameCanvas(bitmap,grid,spot,wide=false) {
    const pitch=grid.pitch*bitmap.width;
    const output=document.createElement('canvas');
    const width=wide?.69:.23;
    output.width=Math.round(pitch*width*6)+40;
    output.height=Math.round(pitch*.134*6)+40;
    const ctx=output.getContext('2d',{willReadFrequently:true});
    ctx.fillStyle='#fff';ctx.fillRect(0,0,output.width,output.height);
    ctx.imageSmoothingQuality='high';
    ctx.drawImage(bitmap,Math.round((grid.left+grid.pitch*(spot.column+(wide?.24:.452)))*bitmap.width),
      Math.round(spot.end*bitmap.height-pitch*.199),Math.round(pitch*width),Math.round(pitch*.134),20,20,output.width-40,output.height-40);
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
  const exactJegallyang=row=>row?.name==='제갈량'&&row.checks?.name===true;
  async function resolveJegallyang(bitmap,grid,row,meter) {
    if(!exactJegallyang(row)||!row.spot||!grid.nativePortrait)return;
    const label=await read(worker,focusedNameCanvas(bitmap,grid,row.spot,true),7,meter,true);
    const text=clean(label.text).replace(/^["“”'_]+|["“”'_]+$/g,'').replace(/[.·]/g,'');
    // The level before the full name anchors the prefix within this crop.
    const labelMatch=text.match(/^(?:lv)?([1-9]|[1-4]\d|50)(sp)?제갈량$/);
    const item=labelMatch&&label.confidence>=72
      ? docRows('general-list').find(g=>g.name===(labelMatch[2]?'SP제갈량':'제갈량'))
      : null;
    (meter.jegallyang??=[]).push({slot:slotKey(row),first:row.name,label:label.text,confidence:label.confidence,resolved:item?.name??null});
    if(!item)return;
    Object.assign(row,{id:item.id,name:item.name,choices:null});
    row.checks.variant=true;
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
      const rubbingMarker=rubbingText([name,second,states[index],recovered].filter(Boolean).join(' '));
      const normal=Boolean(headingVerified&&item&&state&&!expanded&&!rubbingMarker);
      meter.tacticTable.slots.push({index,name,retry:second??null,id:item?.id??null,normal,state,statusText:states[index],recovered:recovered??null,agreement:result.agreement});
      if(blocked||!name&&!second&&!states[index])continue;
      const reason=rubbingMarker?'탁본 · 전법 관리에서 수량 설정':!item?'기준 DB 미등록':!headingVerified?'전법 목록 제목 확인 필요':'실제 습득 여부 확인 필요';
      rows.push(proposal(item,{name:item?.name??(name||second),engine:'tactic-table',normal,tacticSlot:index,tacticObservation:headingVerified&&!expanded?state:null,observedId:item?.id??null,
        agreement:result.agreement,rubbingMarker,choices:item?null:result.choices,ownership:state?'owned':'unknown',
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
      const footer=rosterListed?await read(worker,canvas(bitmap,
        meter.portrait?[.36,.945,.39,.05]:[.64,.903,.26,.09],2),11,meter):null;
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
      const explicitOwnedHeader=/^(?:보유장수|내장수)$/.test(heading);
      const rosterFooter=/장수/.test(footer?.text??'')&&capacity;
      ordinaryRoster=Boolean(!forced&&rosterListed&&!blockedRoster(footer?.text??'')&&
        (explicitOwnedHeader||(meter.portrait?rosterFooter:!grid.inferred&&(capacity||matchingBadges>=2))));
      let controls;
      if(!ordinaryRoster&&!forced&&meter.portrait&&rosterListed&&heading==='장수'&&
        !blockedRoster(footer?.text??'')){
        controls=await portraitRosterControls(bitmap,worker,meter);
        if(cycle!==generation)return;
        ordinaryRoster=controls.verified;
      }
      meter.roster={header:header.text,footer:footer?.text,listed:rosterListed,ordinaryRoster,
        blocked:blocked||Boolean(controls?.negative),activeBadges,matchingBadges,
        ...(controls?{inventoryControls:controls}:{})};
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
      for(const row of proposed){
        await resolveNoshik(bitmap,grid,row,meter);
        if(cycle!==generation)return;
        if(ordinaryRoster)await verifyUsageMarker(bitmap,grid,row,meter);
        if(cycle!==generation)return;
        qualifyGeneral(row,factions.get(slotKey(row)),ordinaryRoster);
      }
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
        if(!accepted.has(slotKey(row))){
          await resolveNoshik(bitmap,grid,row,meter);
          if(cycle!==generation)return;
        }
        const conflict=previous?.id&&row.id&&previous.id!==row.id;
        row.specialMarker=previous?.specialMarker||Boolean(row.spot&&hasUsageMarker(bitmap,grid,row.spot));
        row.usageConfirmed=previous?.usageConfirmed||realUsage(row.observation);
        row.usageHint=previous?.usageHint;
        if(ordinaryRoster&&!previous?.checks?.name&&!row.usageConfirmed)await verifyUsageMarker(bitmap,grid,row,meter);
        if(cycle!==generation)return;
        qualifyGeneral(row,factions.get(slotKey(row)),ordinaryRoster);
        if(conflict){row.normal=false;row.reason='두 OCR 엔진의 장수명이 다름';}
      }
      for(const row of proposed.filter(exactJegallyang)){
        await resolveJegallyang(bitmap,grid,row,meter);
        if(cycle!==generation)return;
        qualifyGeneral(row,factions.get(slotKey(row)),ordinaryRoster);
      }
      const bySlot=new Map(proposed.map(row=>[slotKey(row),row]));
      meter.nameFallbackSlots=recovered.map(row=>({slot:slotKey(row),name:row.name,confidence:row.confidence??null,observation:row.observation??null}));
      for(const row of recovered) {
        const key=slotKey(row);
        const first=proposed.find(other=>slotKey(other)===key);
        if(first&&(exactJegallyang(first)||meter.jegallyang?.some(entry=>entry.slot===key))){
          const conflict=row.checks?.name&&row.name!==first.name&&
            (row.name!=='제갈량'||first.name!=='SP제갈량');
          if(conflict){first.normal=false;first.reason='두 OCR 엔진의 장수명이 다름';}
          (meter.jegallyangFallback??=[]).push({slot:key,kept:first.name,fallback:row.name,conflict:Boolean(conflict)});
          continue;
        }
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
  const existing = (kind,item) => generalKind(kind)
    ? getEffectiveOwnedGenerals().includes(item.name) : ownsTactic(item.name);
  const aliases = (kind,id) => docRows(kind).find(r=>r.id===id);
  function negativeRoster(f) {
    if (f.kind!=='general-list') return false;
    const evidence=f.meter?.roster;
    return Boolean(f.blocked||evidence?.blocked||[evidence?.header,evidence?.footer,
      ...(evidence?.activeBadges??[]),f.raw].some(text=>text&&blockedRoster(text)));
  }
  function safeSource(f) {
    if(f.status!=='done'||f.excluded||f.blocked||negativeRoster(f)||f.override)return false;
    if(f.kind==='tactic-list')return f.rows.some(r=>r.checks?.list&&r.checks.ownership);
    return f.kind==='general-list'&&f.meter?.roster?.listed===true&&f.meter.layout?.detected===true;
  }
  function slotIdentity(f,r) {
    const spot=r.spot;
    if(!validHash(f.hash)||!Number.isFinite(spot?.end)||!Number.isInteger(spot.column)||spot.column<0)return null;
    return 'ocr-'+f.hash+'-'+String(spot.end)+'-'+spot.column;
  }
  function confirmedGeneral(f,r) {
    const item=aliases(f.kind,r.id);
    return Boolean(item&&slotIdentity(f,r)&&r.checks?.name&&r.checks.variant&&
      (!r.faction||r.faction===item.faction)&&r.agreement>=.9&&dbKey(r.name)===dbKey(item.name)&&
      f.meter?.roster?.ordinaryRoster===true&&!r.dbMissing&&r.reason!=='두 OCR 엔진의 장수명이 다름');
  }
  function visiblePairs() {
    return files.filter(f=>f.status==='done'&&!f.excluded&&!f.blocked&&!negativeRoster(f)&&
      ['general-list','tactic-list'].includes(f.kind)).flatMap(f=>f.rows.map(r=>({f,r})));
  }
  function table() {
    return {uncertain:visiblePairs().concat([...manual.values()]),
      repeated:files.filter(f=>f.status==='duplicate').length};
  }
  function samePhysicalSlot(a,b) {
    if(a.f.hash!==b.f.hash||a.r.spot?.column!==b.r.spot?.column)return false;
    const aspect=a.f.resolution?.width/a.f.resolution?.height;
    const margin=Number.isFinite(aspect)?(a.f.meter?.layout?.pitch??0)*aspect*.15:0;
    return a.slot===b.slot||Math.abs(a.r.spot.end-b.r.spot.end)<margin;
  }
  function generalPhotoOffset(a,b) {
    if(!a.grid||!b.grid||a.columns!==b.columns)return {reason:'grid-unavailable-or-different'};
    const shifts=new Set();
    for(const x of a.cells.values())for(const y of b.cells.values()){
      if(x.column===y.column&&x.r.id===y.r.id)shifts.add(x.line-y.line);
    }
    const possible=[];
    for(const shift of shifts){
      const names=new Set(),columns=new Set();
      let conflict=false;
      for(const y of b.cells.values()){
        const x=a.cells.get((y.line+shift)+':'+y.column);
        if(!x)continue;
        if(x.r.id!==y.r.id){conflict=true;break;}
        names.add(x.r.id);columns.add(x.column);
      }
      if(!conflict)possible.push({shift,anchors:names.size,columns:columns.size});
    }
    const supported=possible.filter(match=>match.anchors>=3&&match.columns>=2);
    if(supported.length===1)return supported[0];
    return {reason:supported.length?'ambiguous-overlap':possible.length?'insufficient-neighbours':'no-consistent-overlap'};
  }
  function generalQuantityEvidence(candidates) {
    const photos=new Map();
    const sortSlots=(a,b)=>a.slot.localeCompare(b.slot);
    for(const pair of [...candidates].sort(sortSlots)){
      const {f,r}=pair,layout=f.meter.layout;
      if(!photos.has(f.hash))photos.set(f.hash,{hash:f.hash,columns:layout.columns,grid:true,cells:new Map(),pairs:[],links:[]});
      const photo=photos.get(f.hash);
      if(photo.pairs.some(other=>samePhysicalSlot(other,pair)))continue;
      photo.pairs.push(pair);
      const ends=layout.rows??[];
      const line=ends.findIndex(end=>samePhysicalSlot(pair,{f,r:{spot:{end,column:r.spot.column}}}));
      if(line<0||r.spot.column>=photo.columns){photo.grid=false;continue;}
      const cell=line+':'+r.spot.column;
      if(photo.cells.has(cell))photo.grid=false;
      else photo.cells.set(cell,{...pair,line,column:r.spot.column});
    }
    const frames=[...photos.values()], comparisons=[], components=[];
    for(let i=0;i<frames.length;i++)for(let j=i+1;j<frames.length;j++){
      const a=frames[i],b=frames[j],match=generalPhotoOffset(a,b);
      comparisons.push({photos:[a.hash,b.hash],...match});
      if(!Object.hasOwn(match,'shift'))continue;
      a.links.push([b,match.shift]);b.links.push([a,-match.shift]);
    }
    const visited=new Set();
    for(const first of frames){
      if(visited.has(first))continue;
      const offsets=new Map([[first,0]]),queue=[first],cells=new Map();
      let conflict=false;
      for(const photo of queue){
        visited.add(photo);
        const offset=offsets.get(photo);
        for(const [other,shift] of photo.links){
          if(!offsets.has(other)){offsets.set(other,offset+shift);queue.push(other);}
          else if(offsets.get(other)!==offset+shift)conflict=true;
        }
        for(const pair of photo.cells.values()){
          const cell=(offset+pair.line)+':'+pair.column;
          const prior=cells.get(cell);
          if(!prior)cells.set(cell,pair);
          else if(prior.r.id!==pair.r.id)conflict=true;
        }
      }
      if(conflict)comparisons.push({photos:queue.map(photo=>photo.hash),reason:'conflicting-transitive-overlap'});
      if(conflict||queue.length===1)components.push(...queue.map(photo=>photo.pairs));
      else components.push([...cells.values()]);
    }
    // Unaligned groups may show the same cards. Use the largest proven count,
    // never the sum of independent groups.
    const best=new Map(),appearances=new Map();
    for(const component of components){
      const counts=new Map();
      for(const pair of component){
        const id=pair.r.id,slots=counts.get(id)??[];
        slots.push(pair.slot);counts.set(id,slots);
      }
      for(const [id,slots] of counts){
        appearances.set(id,(appearances.get(id)??0)+1);
        if(slots.length>(best.get(id)?.length??0))best.set(id,slots);
      }
    }
    return {best,appearances,comparisons};
  }
  function automaticGenerals() {
    const pairs=visiblePairs().filter(({f})=>f.kind==='general-list'),groups=new Map(),plans=[];
    for(const {f,r} of pairs){
      if(!safeSource(f)||!confirmedGeneral(f,r))continue;
      const item=aliases(f.kind,r.id),entry=V4Inventory.entry(item);
      const owned=state.ownedGenerals.includes(item.name)&&entry.copies?.length!==0;
      const savedStatus=Inventory.main(entry).status;
      if(!permanentAllowed(item)||r.usageConfirmed||realUsage(r.observation)||
        ['등용','체험'].includes(savedStatus)||(!owned&&trialCandidates().includes(item.name))){
        r.routeReason='등용·체험 여부 확인 필요';continue;
      }
      const group=groups.get(r.id)??[];
      group.push({f,r,slot:slotIdentity(f,r)});groups.set(r.id,group);
    }
    const candidates=[...groups.values()].flat();
    const eligible=candidates.filter(a=>{
      if(!candidates.some(b=>b.r.id!==a.r.id&&samePhysicalSlot(a,b)))return true;
      a.r.routeReason='같은 카드 칸에서 다른 장수명이 확인됨';return false;
    });
    const evidence=generalQuantityEvidence(eligible);
    const quantities=[];
    timing.generalQuantity={comparisons:evidence.comparisons,quantities};
    for(const [id,group] of groups){
      const rows=group.filter(pair=>eligible.includes(pair));
      if(!rows.length)continue;
      const item=aliases('general-list',id),entry=V4Inventory.entry(item);
      const slots=evidence.best.get(id)??[];
      const existing=entry.copies?.length??null;
      quantities.push({id,name:item.name,previous:existing,proven:slots.length,
        planned:Math.max(existing??0,slots.length),unaligned:(evidence.appearances.get(id)??0)>1});
      const owned=state.ownedGenerals.includes(item.name);
      plans.push({item,kind:'general-list',rows,slots,unchanged:owned&&
        (entry.copies?.length??0)>=slots.length&&!entry.pendingOwnership});
    }
    return plans;
  }
  function automaticTactics() {
    const tactics=new Map();
    for(const {f,r} of visiblePairs()){
      if(f.kind!=='tactic-list')continue;
      if(r.rubbingMarker||rubbingText(r.name)){r.routeReason='탁본 · 전법 관리에서 수량 설정';continue;}
      const exact=docRows(f.kind).filter(t=>dbKey(t.name)===dbKey(r.name));
      const item=exact.length===1?exact[0]:null;
      if(!item){
        const intrinsic=catalog?.unique_tactics?.find(t=>dbKey(t.name)===dbKey(r.name));
        const outOfSeason=catalog?.inherit_tactics?.find(t=>dbKey(t.name)===dbKey(r.name));
        r.routeReason=intrinsic?'고유 전법 · 해당 장수 관리에서 확인':
          outOfSeason?'시즌 사용 여부 확인 필요':'기준 DB 미등록';
        r.displayName=(intrinsic??outOfSeason)?.name;
        continue;
      }
      if(!safeSource(f)||!r.checks?.list||!r.checks.ownership||!r.tacticObservation)continue;
      const rows=tactics.get(item.id)??[];
      rows.push({f,r,item});tactics.set(item.id,rows);
    }
    return [...tactics.values()].map(rows=>{
      // Training only moves forward. If ready observations disagree, prefer zero available.
      const observations=rows.map(({r})=>r.tacticObservation);
      const trainingProgress=Math.max(...observations.map(x=>x.trainingProgress));
      const ready=observations.filter(x=>x.trainingProgress===100).map(x=>x.remaining).filter(x=>[0,1].includes(x));
      const remaining=ready.length?Math.min(...ready):null;
      const {item,r}=rows[0];
      return {item,kind:'tactic-list',rows,draft:{...r,id:item.id,observedId:item.id,
        tacticObservation:{trainingProgress,remaining}}};
    });
  }
  async function saveRecognizedAssets() {
    const plans=[...automaticGenerals(),...automaticTactics()];
    if(!plans.length)return false;
    if(await withStateWrite(()=>commitPlans(plans)))return true;
    for(const plan of plans)for(const {r} of plan.rows)
      r.routeReason='자동 저장 실패 · 사진을 다시 검사해 주세요';
    return false;
  }
  function commitPlans(plans) {
    if(running||!plans.length)return false;
    const beforeStorage=localStorage.getItem(STORAGE_KEY), before=structuredClone(tracked());
    const previousProposal=armyProposal, protectedBefore=protectedAssetState();
    try {
      for(const plan of plans){
        const {item,kind,rows,slots,unchanged,draft}=plan;
        if(unchanged)continue;
        if(draft) apply(rows[0].f,draft);
        else if(kind==='tactic-list')apply(rows[0].f,rows[0].r);
        else{
          const prior=V4Inventory.entry(item);
          const copies=[...(prior.copies??[])],ids=new Set(copies.map(c=>c.id));
          for(const id of slots){
            if(copies.length>=slots.length)break;
            if(!ids.has(id))copies.push({id,...Inventory.card({...(!copies.length?prior.prior:{}),status:'영구'})});
          }
          userInventory().cards[item.id]={...prior,copies,main:prior.main??copies[0]?.id??null};
          delete userInventory().cards[item.id].pendingOwnership;
          V4Inventory.setGeneral(item,true);
        }
      }
      const handled=new Set(plans.flatMap(plan=>plan.rows.map(x=>x.r)));
      const hashes=files.filter(f=>safeSource(f)&&f.rows.length&&f.rows.every(r=>handled.has(r))).map(f=>f.hash).filter(validHash);
      if(hashes.length)state.ocrHashes=[...new Set([...(state.ocrHashes??[]),...hashes])].slice(-500);
      const conflict=protectedAssetError(protectedBefore);
      if (conflict) throw new Error(conflict);
      if(JSON.stringify(before)!==JSON.stringify(tracked())&&!saveState())throw new Error('브라우저에 저장할 수 없습니다.');
      rememberUndo(before,beforeStorage);
      undo.receipts=new Map(receipts);
      for(const plan of plans){
        receipts.set(plan.item.id,{item:plan.item,kind:plan.kind,trial:plan.draft?.status==='체험'});
        if(plan.manualKey)manual.delete(plan.manualKey);
      }
      for(const f of files)f.rows=f.rows.filter(r=>!handled.has(r));
    }catch(error){
      restoreTracked(before);armyProposal=previousProposal;
      message('등록 실패 · '+error.message);
      return false;
    }
    V4Inventory.refresh();draw();
    message('확인한 항목을 반영했습니다.');
    return true;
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
          const failed=files.find(other=>other.hash===f.hash&&other.rows.some(r=>r.routeReason?.startsWith('자동 저장 실패')));
          if(failed){failed.status='pending';failed.rows=[];failed.error=null;continue;}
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
        const start=performance.now();
        if(!await saveRecognizedAssets())draw();
        batch.render=performance.now()-start;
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
  function permanentOnly(item) {
    return Array.isArray(item?.ownership_modes)&&item.ownership_modes.length===1&&item.ownership_modes[0]==='영구';
  }
  function permanentAllowed(item) {
    return permanentOnly(item)||(!item.trial_only&&!item.research_only);
  }
  function resultCard(badge,name,description,status,content='') {
    return `<article class="ocr23-card ${status==='미확인'?'unknown':''}">
      <div class="ocr23-row"><span class="ocr23-badge">${esc(badge)}</span>
      <div><strong>${esc(name)}</strong><small>${esc(description)}</small></div>${content}</div></article>`;
  }
  function reviewCard({f,r},index) {
    const general=generalKind(f.kind),item=aliases(f.kind,r.id),saved=null;
    const candidates=docRows(f.kind);
    const special=general&&item&&['SP노식','40주년 여포'].includes(item.name);
    const trial=general&&item&&trialCandidates().includes(item.name);
    const matchesSlot=general&&item&&slotIdentity(f,r)&&V4Inventory.entry(item).copies?.some(c=>c.id===slotIdentity(f,r));
    const summary=permanentOnly(item)?'특별판 · 실제 획득한 카드는 영구 보유':(r.routeReason??(matchesSlot?'같은 실물 카드 칸 · 재등록 대상 아님':special?'특별판 · 일반판과 별도':
      trial?'실제 획득은 영구, 체험 이용분만 시즌 종료 시 회수':r.reason||'실물 수량 또는 보유 상태 확인 필요'));
    const knownCount=general&&item?(V4Inventory.entry(item).copies?.length??0):0;
    const countHint=knownCount?'비우면 기존 '+knownCount+'장 유지':'영구·등용은 1장 이상, 체험은 비워 두세요';
    const fields=general?`<label>진영 <select name="faction" required><option value="">진영 확인</option>
      ${['위','촉','오','군','한'].map(v=>option(v,v,saved?.faction??r.faction)).join('')}</select></label>
      <label>보유 유형 <select name="status" required><option value="">보유 유형 확인</option>
      ${['영구','등용','체험'].map(v=>option(v,v,permanentOnly(item)?'영구':saved?.status??r.usageHint)).join('')}</select></label>
      <small data-ownership-note hidden></small>
      <label>현재 실물 카드 총수 <input name="count" inputmode="numeric" value="${esc(saved?.count??'')}" placeholder="${esc(countHint)}"></label>
      <details data-review-optional><summary>상세 설정 (선택)</summary><div class="ocr-review-optional-fields">
      <label>적용 카드 <select name="copy"><option value="">주력 카드</option>
      ${(item?V4Inventory.entry(item).copies??[]:[]).map((c,i)=>option(c.id,'보유 카드 '+(i+1),saved?.copy)).join('')}</select></label>
      <label>진급 <input name="rank" inputmode="numeric" value="${esc(saved?.rank??'')}" placeholder="선택"></label>
      <label>레벨 <input name="level" inputmode="numeric" value="${esc(saved?.level??'')}" placeholder="선택"></label>
      <label>각성 <select name="awake"><option value="">기존 기록 유지</option>${option('true','각성 완료',saved?.awake)}${option('false','미각성',saved?.awake)}</select></label>
      </div></details>`:
      `<label>습득 상태 <select name="learned" required><option value="">습득 여부 확인</option><option value="yes"${saved?' selected':''}>습득 완료</option></select></label>`;
    const noRegistration=r.rubbingMarker||r.routeReason?.startsWith('탁본')||r.routeReason?.startsWith('고유 전법');
    const content=noRegistration?'':`<button type="button" data-review-open="${index}" class="ocr23-pill">확인하기</button>`;
    const card=resultCard(special?'특':trial?'체':general?(item?.faction??'?'):(item?.rank??'?'),
      item?.name??r.displayName??r.name,summary,'미확인',content);
    if(noRegistration)return card;
    return card.replace('</article>',`<form data-review-form="${index}" novalidate hidden>
      <label>기준 DB 이름 <input name="name" list="ocr23-choices-${index}" value="${esc(saved?.name??item?.name??'')}" required></label>
      <datalist id="ocr23-choices-${index}">${candidates.map(c=>`<option value="${esc(c.name)}">`).join('')}</datalist>
      ${fields}<p data-review-error id="ocr-review-error-${index}" aria-live="polite" hidden></p><p data-review-ready role="status" hidden>등록할 수 있어요.</p><button type="submit" data-review-save disabled>확인 및 저장</button><button type="button" data-review-cancel="${index}">취소</button></form></article>`);
  }
  function draw() {
    const pairs=table().uncertain;
    const active=generalKind(resultTab);
    const complete=[...receipts.values()].filter(x=>generalKind(x.kind)===active);
    const uncertain=pairs.map((x,index)=>({...x,index})).filter(x=>generalKind(x.f.kind)===active);
    const known=active?complete.filter(x=>!x.trial&&V4Inventory.entry(x.item).copies?.length!=null):complete;
    const unit=active?'장':'개';
    const total=active?known.reduce((n,x)=>n+V4Inventory.entry(x.item).copies.length,0):complete.length;
    
    el('ocr23-complete-count').textContent=total+unit;
    el('ocr23-unknown-count').textContent=uncertain.length+(active?'건':'개');
    el('ocr23-complete-detail').textContent=active?complete.length+'종 · '+total+'장'+(complete.some(x=>x.trial)?' · 체험 '+complete.filter(x=>x.trial).length+'종':''):total+'개';
    el('ocr-files').innerHTML=uncertain.map(x=>reviewCard(x,x.index)).join('')||'<p>미확인 항목이 없습니다.</p>';
    for(const [id,kind] of [['ocr23-general','general-list'],['ocr23-tactic','tactic-list']])
      el(id).setAttribute('aria-selected',String(resultTab===kind));
    renderSearch();
    controls();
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
    const trialOnly=getAllGenerals().find(g=>g.id===item.id)?.trialOnly;
    if(permanentOnly(item)&&r.status!=='영구')throw new Error('이 특별판은 실제 획득 시 영구로만 등록합니다.');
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
        row.copies.push({id:V4Inventory.copyId(),...Inventory.card(row.copies.length?{}:row.prior),...(permanentOnly(item)?{status:'영구'}:{})});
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
  function reviewInput(form,pair) {
    const values=Object.fromEntries(new FormData(form));
    const issues=[];
    const add=(field,text)=>issues.push({field,text});
    if(!pair) return {issues:[{field:null,text:'이 항목은 더 이상 확인할 수 없습니다.'}]};
    const {f,r}=pair;
    const item=docRows(f.kind).find(x=>dbKey(x.name)===dbKey(values.name));
    if(!item)add('name','기준 DB에 있는 이름을 선택해 주세요.');
    if(f.file&&!safeSource(f))add(null,'보유 목록으로 확인할 수 없는 사진입니다.');
    if(generalKind(f.kind)){
      const {status,count,copy,rank,level,awake}=values;
      if(!values.faction)add('faction','진영을 선택해 주세요.');
      else if(item&&item.faction!==values.faction)add('faction','기준 DB의 진영과 일치해야 합니다.');
      if(!['영구','등용','체험'].includes(status))add('status','보유 유형을 선택해 주세요.');
      else if(permanentOnly(item)&&status!=='영구')add('status','이 특별판은 실제 획득 시 영구로만 등록합니다.');
      else if(status==='체험'){
        if(item&&!trialCandidates().includes(item.name))add('status','이 장수는 현재 서버의 체험 대상이 아닙니다.');
        for(const field of ['count','rank','level','awake','copy'])
          if(values[field])add(field,'체험 장수는 수량·성장·적용 카드를 입력하지 않습니다.');
      }else{
        if(item&&!permanentAllowed(item))add('status','이 장수는 영구·등용으로 등록할 수 없습니다.');
        const existingCount=item?(V4Inventory.entry(item).copies?.length??0):0;
        if(count===''&&!existingCount)add('count','새 장수의 실제 카드 총수를 1장 이상 입력해 주세요.');
        else if(count!==''&&(number(count,1,10000)===null||Number(count)<existingCount))
          add('count','기존 보유보다 적지 않은 실제 총수량을 입력해 주세요.');
        if(item&&rank!==''&&number(rank,0,V4Inventory.cap(item)??-1)===null)add('rank','이 장수의 진급 범위를 확인해 주세요.');
        if(level!==''&&number(level,1,50)===null)add('level','장수 레벨은 1~50으로 입력해 주세요.');
        if(item&&copy&&copy!=='new'&&!V4Inventory.entry(item).copies?.some(c=>c.id===copy))
          add('copy','적용할 보유 카드를 다시 선택해 주세요.');
      }
    }else if(values.learned!=='yes')add('learned','습득 완료 여부를 선택해 주세요.');
    return {issues,item,values,f,r};
  }
  function refreshReviewForm(form) {
    const pair=table().uncertain[Number(form.dataset.reviewForm)];
    const statusInput=form.querySelector('select[name="status"]');
    if(statusInput){
      const selected=Object.fromEntries(new FormData(form));
      const item=pair&&docRows(pair.f.kind).find(x=>dbKey(x.name)===dbKey(selected.name));
      for(const o of statusInput.options)o.disabled=permanentOnly(item)&&o.value!=='영구';
      if(permanentOnly(item))statusInput.value='영구';
      const note=form.querySelector('[data-ownership-note]');
      note.textContent=statusInput.value==='등용'?'조건을 충족하면 영구 보유로 전환되고, 게임에서 다음 시즌 우편함으로 카드가 지급됩니다.':statusInput.value==='체험'?'체험 이용분만 시즌이 끝나면 회수됩니다. 실제 획득한 카드는 영구를 선택하세요.':permanentOnly(item)?'특별판 표시는 카드 종류이며, 실제 획득한 카드는 영구 보유입니다.':'';
      note.hidden=!note.textContent;
    }
    const result=reviewInput(form,pair),{issues}=result;
    const error=form.querySelector('[data-review-error]'),ready=form.querySelector('[data-review-ready]');
    const invalid=new Set(issues.map(x=>x.field));
    const optional=form.querySelector('[data-review-optional]');
    if(optional&&['copy','rank','level','awake'].some(field=>invalid.has(field)))optional.open=true;
    for(const input of form.querySelectorAll('input[name],select[name]')){
      if(invalid.has(input.name)){
        input.setAttribute('aria-invalid','true');input.setAttribute('aria-describedby',error.id);
      }else{
        input.removeAttribute('aria-invalid');input.removeAttribute('aria-describedby');
      }
    }
    const text=[...new Set(issues.map(x=>x.text))].join(' ');
    if(error.textContent!==text)error.textContent=text;
    error.hidden=!issues.length;
    const button=form.querySelector('[data-review-save]');
    const canSave=!issues.length&&!running;
    button.disabled=!canSave;
    ready.hidden=!canSave;
    return {pair,result};
  }
  function stageReview({item,values,f,r},pair) {
    const draft={...proposal(item),normal:true};
    if(generalKind(f.kind)){
      const {status,count,copy,rank,level,awake}=values;
      Object.assign(draft,{status,count,copy,rank,level,awake,faction:values.faction});
    }else if(item.id===r.observedId)Object.assign(draft,{observedId:r.observedId,tacticObservation:r.tacticObservation});
    if(!commitPlans([{item,kind:f.kind,rows:[pair],draft,manualKey:f.file?null:r.id}]))
      throw new Error(el('ocr-message').textContent||'등록하지 못했습니다. 입력값을 확인하세요.');
  }
  function revert() {
    if (!undo||running) return;
    if (JSON.stringify(tracked())!==undo.after||localStorage.getItem(STORAGE_KEY)!==undo.afterStorage) {message('등록 후 보유 기록이 변경되었습니다. 현재 기록을 보존했습니다.');return;}
    try {
      writeStateRaw(undo.beforeStorage);
    } catch(error) {message('취소 결과를 저장하지 못했습니다.');return;}
    restoreTracked(undo.before);
    armyProposal=null;
    for (const [f,rows,status] of undo.rows) Object.assign(f,{rows,status});
    for (const [id,row] of undo.manual) manual.set(id,row);
    if(undo.receipts){receipts.clear();for(const [id,receipt] of undo.receipts)receipts.set(id,receipt);}
    undo=null;V4Inventory.refresh();draw();message('직전 일괄 등록을 취소했습니다.');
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
    el('ocr-undo').onclick=()=>void withStateWrite(revert);
    el('ocr23-general').onclick=()=>{resultTab='general-list';draw();};
    el('ocr23-tactic').onclick=()=>{resultTab='tactic-list';draw();};
    root.onclick=e=>{
      if(e.target.hasAttribute('data-review-open')){
        const form=root.querySelector('[data-review-form="'+e.target.dataset.reviewOpen+'"]');
        form.hidden=false;refreshReviewForm(form);
      }
      if(e.target.hasAttribute('data-review-cancel')){
        root.querySelector('[data-review-form="'+e.target.dataset.reviewCancel+'"]').hidden=true;
      }
    };
    root.oninput=root.onchange=e=>{
      const form=e.target.closest('form[data-review-form]');
      if(form)refreshReviewForm(form);
    };
    root.onsubmit=e=>{
      e.preventDefault();
      const form=e.target;
      const {pair,result}=refreshReviewForm(form);
      if(!pair||running||result.issues.length)return;
      void withStateWrite(()=>{
        try{stageReview(result,pair);}catch(error){
          message(error.message);
          const inline=form.querySelector('[data-review-error]');
          inline.textContent=error.message;inline.hidden=false;
          form.querySelector('[data-review-ready]').hidden=true;
        }
      });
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
      resultTab=searchKind;el('ocr-search').value='';draw();
    };
    el('ocr-added').onclick=e=>{
      if (e.target.dataset.remove) {manual.delete(e.target.dataset.remove);draw();}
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
    const lookup=table();
    return {version:'S1 Ver.2.4',registration:{completed:receipts.size,review:lookup.uncertain.length,
      duplicates:lookup.repeated},timing:structuredClone(timing),browserErrors:[...browserErrors],images:files.map(f=>({
      index:f.index,resolution:f.resolution??null,screen:f.kind??null,status:f.status,blocked:f.blocked??null,
      excluded:Boolean(f.excluded),error:f.error??null,inspection:f.meter??null,
      hashDuplicate:f.status==='duplicate'?f.duplicate??'동일 이미지':null,
      items:f.rows.map(r=>({name:r.name,id:r.id||null,engine:r.engine??null,agreement:r.agreement??null,
        faction:r.faction??null,tacticObservation:r.tacticObservation??null,ownership:r.ownership??'unknown',
        automatic:r.normal,reason:r.routeReason??r.reason??null,spot:r.spot??null,checks:r.checks??null,noshikEvidence:r.noshikEvidence??null,specialMarker:Boolean(r.specialMarker),usageConfirmed:Boolean(r.usageConfirmed),rubbingMarker:Boolean(r.rubbingMarker)}))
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
    
    files.length=0;manual.clear();receipts.clear();undo=null;detailProgress=0;
    el('member-screenshot').value='';
    el('ocr-progress').textContent='';
    draw();
  }
  window.addEventListener('DOMContentLoaded',bind);
  window.addEventListener('lab-catalog-ready',draw);
  return {clearTransient,diagnostics,metrics:()=>structuredClone(timing),results:()=>files.map(({kind,status,rows,slots,index,raw})=>({kind,status,rows:structuredClone(rows),slots,index,raw}))};
})();
