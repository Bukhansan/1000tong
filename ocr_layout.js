'use strict';

const OCRLayout = (() => {
  function raster(image, width) {
    const canvas = document.createElement('canvas');
    canvas.width=width;
    canvas.height=Math.round(image.height*width/image.width);
    const ctx=canvas.getContext('2d',{willReadFrequently:true});
    ctx.drawImage(image,0,0,canvas.width,canvas.height);
    return {canvas, data:ctx.getImageData(0,0,canvas.width,canvas.height).data};
  }
  function wideGrid(image, centerBoundary) {
    const ratio=image.width/image.height;
    if(ratio<1.75||ratio>2.2)return null;
    const {canvas,data}=raster(image,Math.min(1320,image.width));
    const w=canvas.width,h=canvas.height;
    const dark=(x,y)=>{const i=4*(y*w+x);return data[i]<55&&data[i+1]<55&&data[i+2]<55;};
    for (const profile of [
      {columns:8,left:.004,pitch:.1247,start:.104,step:.177},
      {columns:6,left:.004,pitch:.164, start:.104,step:.254}
    ]) {
      const {columns,left,pitch,start,step}=profile;
      const gutters=Array.from({length:columns-1},(_,i)=>Math.round((left+pitch*(i+1))*w));
      const found=gutters.filter(x=>{
        let black=0,total=0;
        for(let y=Math.round(h*.15);y<h*.87;y+=4){black+=Number(dark(x,y));total++;}
        return black/total>.90;
      }).length;
      if(found<columns-2)continue;
      const rows=[];
      const boundary=(center)=>{
        const points=[];
        for(let y=Math.max(0,Math.round(center-w*.017));y<Math.min(h,center+w*.017);y++) {
          let hits=0,total=0;
          for(let x=Math.round(w*.035);x<w*.98;x+=5){hits+=Number(dark(x,y));total++;}
          if(hits/total>.89)points.push(y);
        }
        return centerBoundary?points.reduce((best,y)=>best==null||Math.abs(y-center)<Math.abs(best-center)?y:best,null):points[0];
      };
      const top=boundary(h*start);
      if(top==null)continue;
      for(let center=top+step*w;center<h*.91;center+=step*w) {
        const end=boundary(center);
        if(end!=null)rows.push(end/h);
      }
      if(rows.length)return {rows,...profile,wideLabel:centerBoundary};
    }
    return null;
  }
  function spans(length, predicate) {
    const result=[];
    for(let i=0;i<length;i++) {
      if(!predicate(i))continue;
      const start=i;
      while(i+1<length&&predicate(i+1))i++;
      result.push([start,i+1]);
    }
    return result;
  }
  function sampled(image,maxWidth=1320) {
    const {canvas,data}=raster(image,Math.min(maxWidth,image.width));
    const {width:w,height:h}=canvas;
    const light=(x,y)=>Math.max(data[4*(y*w+x)],data[4*(y*w+x)+1],data[4*(y*w+x)+2]);
    return {w,h,light};
  }
  function series(points,min,max,counts,fits=()=>true) {
    for(const count of counts)for(let i=0;i+count-1<points.length;i++) {
      const slice=points.slice(i,i+count);
      const pitch=(slice.at(-1)-slice[0])/(count-1);
      if(pitch<min||pitch>max||!fits(slice,pitch))continue;
      if(slice.every((x,j)=>Math.abs(x-slice[0]-j*pitch)<pitch*.045))return {slice,pitch};
    }
    return null;
  }
  function adaptiveWide(image, inferred=false) {
    const {w,h,light}=sampled(image);
    const middle=([a,b])=>(a+b)/2;
    const gutters=spans(w,x=>{
      let sum=0,sq=0,dark=0,n=0;
      for(let y=Math.round(h*.11);y<h*.89;y+=3){
        const v=light(x,y);sum+=v;sq+=v*v;dark+=Number(v<78);n++;
      }
      return dark/n>.76&&sq/n-(sum/n)**2<19**2;
    }).filter(([a,b])=>b-a>=w*.003&&b-a<=w*.027).map(middle);
    const counts=inferred?Array.from({length:Math.min(11,gutters.length)-1},(_,i)=>Math.min(11,gutters.length)-i):[7,5];
    const repeat=series(gutters,w*(inferred?.045:.075),w*(inferred?.295:.16),counts,
      (slice,pitch)=>!inferred||slice[0]-pitch>=0&&slice.at(-1)+pitch<=w);
    if(!repeat)return null;
    const {slice,pitch}=repeat, columns=slice.length+1,left=slice[0]-pitch;
    if(left<0||left+pitch*columns>w)return null;
    const bands=spans(h,y=>{
      if(y<h*.085||y>h*.94)return false;
      let sum=0,sq=0,n=0;
      for(let col=0;col<columns;col++)for(let t=.18;t<.84;t+=.10){
        const v=light(Math.floor(left+(col+t)*pitch),y);sum+=v;sq+=v*v;n++;
      }
      return sum/n<82&&sq/n-(sum/n)**2<19**2;
    }).filter(([a,b])=>b-a>=pitch*.033);
    const pairs=bands.flatMap(([top,topEnd])=>bands.filter(([end])=>end-topEnd>pitch*(inferred?1.23:1.32)&&end-topEnd<pitch*(inferred?1.55:1.40)).map(([end])=>({top:topEnd,end})));
    const full=pairs.filter((row,i)=>pairs.some((other,j)=>i!==j&&(Math.abs(other.end-row.top)<pitch*.15||Math.abs(other.top-row.end)<pitch*.15)));
    if(full.length<2)return null;
    const distinct=[...new Map(full.map(row=>[row.end,row])).values()].sort((a,b)=>a.end-b.end);
    const first=distinct[0];
    // A cropped portrait can still show its badge/name strip immediately above a verified next row.
    const previous=bands.find(([start,end])=>Math.abs(end-first.top)<pitch*.10&&start>h*.18);
    if(previous)distinct.unshift({top:h*.09,end:previous[0]});
    return {columns,left:left/w,pitch:pitch/w,rows:distinct.map(row=>row.end/h),
      bounds:distinct.map(row=>[row.top/h,row.end/h]),wideLabel:true,adaptive:true,inferred};
  }
  function joinSpans(bands,gap) {
    const joined=[];
    for(const [a,b] of bands){
      const prev=joined.at(-1);
      if(prev&&a-prev[1]<=gap)prev[1]=b;
      else joined.push([a,b]);
    }
    return joined;
  }

  function portraitCards(image) {
    const {w,h,light}=sampled(image,472);
    const quiet=(start,end,read,maxDeviation)=>{
      let n=0,sum=0,squares=0;
      for(let i=start;i<end;i++){const v=read(i);n++;sum+=v;squares+=v*v;}
      return n>0&&sum/n<85&&squares/n-(sum/n)**2<maxDeviation**2;
    };
    const gaps=spans(w,x=>quiet(Math.round(h*.135),Math.round(h*.875),y=>light(x,y),10))
      .filter(([a,b])=>b-a>=w*.008&&b-a<=w*.042&&a>w*.025&&b<w*.975);
    const x=gaps.map(([a,b])=>(a+b)/2);
    if(x.length<2)return null;
    const pitch=(x.at(-1)-x[0])/(x.length-1);
    if(pitch<w*.11||pitch>w*.34||x.some((v,i)=>Math.abs(v-x[0]-i*pitch)>pitch*.06))return null;
    const columns=x.length+1,left=x[0]-pitch;
    if(left<0||left+columns*pitch>w)return null;
    const sample=Array.from({length:columns},(_,col)=>Array.from({length:18},(_,i)=>Math.floor(left+(col+.19+i*.034)*pitch))).flat();
    const bands=joinSpans(spans(h,y=>y>h*.09&&y<h*.93&&quiet(0,sample.length,i=>light(sample[i],y),14)),pitch*.034)
      .filter(([a,b])=>b-a>=pitch*.034);
    const bounds=[];
    for(let i=1;i<bands.length;i++){
      const top=bands[i-1][1],end=bands[i][0];
      if(end-top>pitch*1.16&&end-top<pitch*1.52)bounds.push([top,end]);
    }
    if(bounds.length<2)return null;
    const ends=bounds.map(x=>x[1]);
    const rhythm=ends.slice(1).map((end,i)=>{
      const distance=end-ends[i],steps=Math.max(1,Math.round(distance/(pitch*1.46)));
      return distance/steps;
    }).sort((a,b)=>a-b);
    const step=rhythm[Math.floor(rhythm.length/2)];
    if(step>pitch*1.32&&step<pitch*1.58){
      const refined=[bounds[0]];
      for(let i=1;i<bounds.length;i++){
        const [top,end]=bounds[i],previous=refined.at(-1)[1];
        const count=Math.round((end-previous)/step);
        if(count>=2&&count<=5&&Math.abs(end-previous-count*step)<step*.16){
          for(let gap=1;gap<count;gap++){
            const center=previous+gap*step;
            const nearest=bands.filter(([a])=>Math.abs(a-center)<step*.085).sort((a,b)=>Math.abs(a[0]-center)-Math.abs(b[0]-center))[0];
            if(nearest)refined.push([nearest[0]-step*.87,nearest[0]]);
          }
        }
        const expected=refined.at(-1)[1]+step;
        refined.push([top,i===bounds.length-1&&Math.abs(expected-end)<step*.07?Math.max(end,expected):end]);
      }
      bounds.splice(0,bounds.length,...refined);
    }
    const empty=[];
    for(const [top,end] of bounds)for(let c=0;c<columns;c++){
      let n=0,sum=0,squares=0;
      for(let y=top+6;y<end-5;y+=8)for(let x=Math.round(left+pitch*(c+.24));x<left+pitch*(c+.78);x+=6){
        const v=light(x,y);n++;sum+=v;squares+=v*v;
      }
      empty.push(n>0&&squares/n-(sum/n)**2<13**2);
    }
    return {columns,left:left/w,pitch:pitch/w,rows:bounds.map(x=>x[1]/h),bounds:bounds.map(x=>x.map(y=>y/h)),
      empty,wideLabel:true,adaptive:true,nativePortrait:true};
  }

  function portraitTacticTable(image) {
    const {w,h,light}=sampled(image,472);
    let columns,top=0,bottom=0;
    for(let y=Math.round(h*.14);y<h*.65;y++){
      const cells=spans(w,x=>light(x,y)>158).filter(([a,b])=>b-a>w*.10);
      if(cells.length!==4||cells[0][0]>w*.13||cells.at(-1)[1]<w*.87||
        cells.slice(1).some(([a],i)=>a-cells[i][1]>w*.024))continue;
      columns=cells;top=bottom=y;
      const bright=row=>cells.filter(([l,r])=>light(Math.floor(l+(r-l)*.12),row)>139).length>=3;
      while(top>0&&bright(top-1))top--;
      while(bottom<h-1&&bright(bottom+1))bottom++;
      if(bottom-top>=h*.008)break;
      columns=null;
    }
    if(!columns)return null;
    const [name,,rate,status]=columns;
    const ink=joinSpans(spans(h,y=>{
      if(y<bottom+h*.018||y>h*.859)return false;
      let count=0;
      for(let x=Math.floor(status[0]+(status[1]-status[0])*.18);x<status[1]-(status[1]-status[0])*.19;x+=2)
        if(light(x,y)>104)count++;
      return count>=3;
    }),h*.003).filter(([a,b])=>b-a>=h*.003&&b-a<=h*.023);
    if(ink.length<3)return null;
    const centers=ink.map(([a,b])=>(a+b)/2);
    const nearest=centers.slice(1).map((y,i)=>y-centers[i]).filter(x=>x>h*.035&&x<h*.085).sort((a,b)=>a-b);
    if(nearest.length<2)return null;
    const pitch=nearest[Math.floor(nearest.length/2)];
    const anchors=centers.filter((y,i)=>centers.some((v,j)=>i!==j&&Math.abs(Math.abs(y-v)-pitch)<pitch*.17));
    if(anchors.length<3)return null;
    const expanded=anchors[0]>bottom+pitch*1.5||anchors.some((x,i)=>i&&x-anchors[i-1]>pitch*1.6);
    const [l,r]=name,[sl,sr]=status;
    const cells=anchors.map(y=>({
      name:[(l+(r-l)*.29)/w,(y-pitch*.20)/h,(r-l)*.70/w,pitch*.4/h],
      status:[sl/w,(y-pitch*.19)/h,(sr-sl)/w,pitch*.39/h]
    }));
    return {header:[l/w,top/h,(sr-l)/w,(bottom-top+1)/h],columns:[name,rate,status].map(x=>x.map(x=>x/w)),
      rows:anchors.map(y=>[(y-pitch*.27)/h,(y+pitch*.73)/h]),cells,expanded};
  }

  function tacticTable(image) {
    const {w,h,light}=sampled(image);
    let header=null;
    for(let y=Math.floor(h*.105);y<h*.34;y++) {
      const cells=spans(w,x=>light(x,y)>163).filter(([a,b])=>b-a>w*.029);
      if(cells.length!==5)continue;
      const [name,type,rate,description,status]=cells;
      if(name[0]<w*.045||status[1]-name[0]<w*.49||description[1]-description[0]<w*.20||
        cells.slice(1).some((c,i)=>c[0]-cells[i][1]>w*.012))continue;
      if(!header||description[1]-description[0]>header.cells[3][1]-header.cells[3][0])header={cells,y};
    }
    if(!header)return null;
    const {cells,y}=header;
    const heightProbe=row=>cells.filter(([a,b])=>light(Math.floor(a+(b-a)*.12),row)>140).length;
    let top=y,bottom=y;
    while(top>0&&heightProbe(top-1)>=4)top--;
    while(bottom+1<h&&heightProbe(bottom+1)>=4)bottom++;
    if(bottom-top<h*.013||bottom-top>h*.068)return null;
    const [name,,rate,description,status]=cells;
    const profile=Array.from({length:h},(_,row)=>{
      let sum=0,n=0;
      for(let x=description[0]+Math.round((description[1]-description[0])*.65);x<description[1]-5;x+=5){sum+=light(x,row);n++;}
      return sum/n;
    });
    const edges=spans(h,row=>row>bottom+h*.025&&row<h*.895&&Math.abs(profile[row+1]-profile[row-1])>11)
      .flatMap(([a,b])=>Array.from({length:b-a},(_,i)=>a+i));
    let best=[];
    for(const first of edges)for(const second of edges) {
      const pitch=second-first;
      if(pitch<h*.065||pitch>h*.14)continue;
      const packet=[first,second];
      for(let target=second+pitch;target<h*.91;target+=pitch){
        const near=edges.find(edge=>Math.abs(edge-target)<h*.009);
        if(near==null)break;
        packet.push(near);
      }
      if(packet.length>best.length)best=packet;
    }
    if(best.length<4)return null;
    const pitch=(best.at(-1)-best[0])/(best.length-1);
    const starts=[];
    for(let start=best[0];start-pitch>bottom-h*.007;start-=pitch)starts.unshift(start-pitch);
    for(let start=best[0];start<h*.9;start+=pitch)starts.push(start);
    const cols=[name,rate,status].map(([a,b])=>[a/w,b/w]);
    return {header:[name[0]/w,top/h,(status[1]-name[0])/w,(bottom-top+1)/h],
      columns:cols,rows:starts.filter(start=>start+pitch*.68<h*.9).map(start=>[start/h,Math.min(start+pitch,h*.9)/h])};
  }

  function grid(image, centerBoundary=false) {
    if (image.width/image.height<2.25) return wideGrid(image,centerBoundary) ?? (centerBoundary?null:adaptiveWide(image));
    if (image.width/image.height>2.65) return null;
    const {canvas,data}=raster(image,Math.min(2048,image.width));
    const {width:w,height:h}=canvas;
    const darkness=Array.from({length:h},(_,y)=>{
      let dark=0, n=0;
      for (let c=0;c<8;c++) for (let x=Math.round(w*(.155+c*.09));x<w*(.219+c*.09);x+=2) {
        const i=4*(y*w+x);
        if (Math.max(data[i],data[i+1],data[i+2])<42) dark++;
        n++;
      }
      return dark/n;
    });
    const step=Math.round(w*.1288);
    let best, score=0;
    for (let y=Math.round(h*.17); y<h*.91-step; y++) {
      const second=y+step;
      const ends=[y,second];
      if (darkness[y]<.90 || darkness[second]<.90) continue;
      for (const neighbor of [y-step,second+step]) if (neighbor>h*.16 && neighbor<h*.92 && darkness[neighbor]>.88) ends.push(neighbor);
      const strength=ends.reduce((sum,end)=>sum+darkness[end],0)+ends.length*.12;
      if (strength>score) {score=strength;best=ends.sort((a,b)=>a-b);}
    }
    if (!best) return null;
    // The layout has vertical black gutters at the same eight-column pitch.
    const gutters=Array.from({length:7},(_,i)=>Math.round((.2305+i*.09)*w));
    const aligned=gutters.filter(x=>{
      let hits=0, n=0;
      for (let y=Math.round(h*.14);y<h*.89;y+=3) {
        const i=4*(y*w+x);
        if (Math.max(data[i],data[i+1],data[i+2])<62) hits++;
        n++;
      }
      return hits/n>.70;
    }).length;
    return aligned>=5 ? {rows:best.map(y=>y/h),columns:8,left:.145,pitch:.09,classic:true} : null;
  }
  // Strip only uniform near-black padding verified outside the inferred content rectangle.
  function paddedViewport(image) {
    const {canvas,data}=raster(image,Math.min(256,image.width));
    const {width:w,height:h}=canvas;
    const lit=(x,y)=>Math.max(data[(y*w+x)*4],data[(y*w+x)*4+1],data[(y*w+x)*4+2])>24;
    const edge=(length,depth,isColumn)=>{
      const active=[];
      for(let i=0;i<length;i++){
        let count=0;
        for(let j=0;j<depth;j++)count+=Number(isColumn?lit(i,j):lit(j,i));
        if(count>=Math.max(3,depth*.045))active.push(i);
      }
      return active.length?[active[0],active.at(-1)+1]:null;
    };
    const x=edge(w,h,true),y=edge(h,w,false);
    if(!x||!y)return null;
    const margins=[x[0]/w,(w-x[1])/w,y[0]/h,(h-y[1])/h];
    const opposed=(a,b)=>a>=.018&&b>=.018;
    const horizontal=opposed(margins[0],margins[1]),vertical=opposed(margins[2],margins[3]);
    if(!horizontal&&!vertical)return null;
    const [left,right]=horizontal?x:[0,w], [top,bottom]=vertical?y:[0,h];
    if((right-left)/w<.45||(bottom-top)/h<.24)return null;
    let colored=0,outside=0;
    for(let j=0;j<h;j++)for(let i=0;i<w;i++){
      if(i>=left&&i<right&&j>=top&&j<bottom)continue;
      outside++;colored+=Number(lit(i,j));
    }
    if(!outside||colored/outside>.012)return null;
    const x0=Math.max(0,Math.floor((left-1)*image.width/w));
    const y0=Math.max(0,Math.floor((top-1)*image.height/h));
    const x1=Math.min(image.width,Math.ceil((right+1)*image.width/w));
    const y1=Math.min(image.height,Math.ceil((bottom+1)*image.height/h));
    return [x0,y0,x1-x0,y1-y0];
  }
  const inferredGrid=image=>adaptiveWide(image,true);
  // A landscape game viewport may be centered in a portrait capture.
  // Only strip near-black margins. An arbitrary bright content band is insufficient.
  function portraitViewport(image) {
    const {canvas,data}=raster(image,192);
    const {width:w,height:h}=canvas;
    const occupied=[];
    for(let y=0;y<h;y++) {
      let lit=0;
      for(let x=8;x<w-8;x+=2) {
        const i=4*(y*w+x);
        if(Math.max(data[i],data[i+1],data[i+2])>38)lit++;
      }
      if(lit>=9)occupied.push(y);
    }
    const runs=[];
    for(const y of occupied) {
      const last=runs.at(-1);
      if(last&&y-last[1]<=Math.round(w*.04))last[1]=y;
      else runs.push([y,y]);
    }
    const candidates=runs.filter(([top,bottom])=>w/(bottom-top+1)>=1.75&&w/(bottom-top+1)<=2.65);
    if(candidates.length!==1)return null;
    const [top,bottom]=candidates[0];
    if(occupied.filter(y=>y<top||y>bottom).length>h*.065)return null;
    const y=Math.round(top/h*image.height);
    return [0,y,image.width,Math.min(image.height-y,Math.round((bottom+1-top)/h*image.height))];
  }

  function portraitGrid(image) {
    const {canvas,data}=raster(image,270);
    const {width:w,height:h}=canvas;
    const dark=(x,y)=>{const i=(y*w+x)*4;return Math.max(data[i],data[i+1],data[i+2])<50;};
    const density=y=>{
      let hits=0,total=0;
      for(let x=Math.round(w*.06);x<w*.94;x+=3){hits+=Number(dark(x,y));total++;}
      return hits/total;
    };
    const rowEnds=[];
    let previousDark=false;
    for(let y=Math.round(h*.16);y<h*.90;y++) {
      const boundary=density(y)>.91;
      if(boundary&&!previousDark&&density(y-4)<.67)rowEnds.push(y);
      previousDark=boundary;
    }
    for(const columns of [3,4,5,6]) {
      const left=.025,pitch=.95/columns;
      const rows=[];
      for(const end of rowEnds) {
        const top=Math.round(end-pitch*w*.92);
        if(top<h*.10)continue;
        let supported=0;
        for(let col=1;col<columns;col++) {
          const x=Math.round((left+col*pitch)*w), delta=Math.round(pitch*w*.15);
          let hits=0,total=0;
          for(let y=top;y<end-4;y+=3) {
            if(dark(x,y)&&(!dark(x-delta,y)||!dark(x+delta,y)))hits++;
            total++;
          }
          if(total&&hits/total>.62)supported++;
        }
        if(supported===columns-1)rows.push(end/h);
      }
      if(rows.length>=2&&rows.some((y,i)=>i>0&&(y-rows[i-1])*h/w/pitch>1.05&&(y-rows[i-1])*h/w/pitch<2.25))
        return {rows,columns,left,pitch,portrait:true};
    }
    return null;
  }
  function atlas(image,layout,skip=new Set(),status=false) {
    const {rows,columns,left,pitch,classic,wideLabel}=layout;
    const tileW=classic?245:204,tileH=classic?76:52;
    const bands=Math.ceil(columns/4);
    const out=document.createElement('canvas');
    out.width=tileW*4;out.height=tileH*rows.length*bands;
    const ctx=out.getContext('2d');
    ctx.fillStyle='#202020';ctx.fillRect(0,0,out.width,out.height);
    ctx.filter='grayscale(1) contrast(1.30)';
    rows.forEach((end,j)=>{
      for (let column=0;column<columns;column++) {
        if(skip.has(end+'|'+column))continue;
        const x=(left+pitch*(column+(layout.adaptive?.18:classic?1/6:.25)))*image.width;
        const offset=status?pitch*.91:classic?.026:pitch*(wideLabel?.166:.145);
        const y=end*image.height-image.width*offset;
        const tx=column%4*tileW, ty=(j*bands+Math.floor(column/4))*tileH;
        ctx.drawImage(image,x,y,image.width*(classic?.068:pitch*.70),image.width*(status?pitch*.38:classic?.020:pitch*(wideLabel?.176:.132)),tx+(classic?9:8),ty+(classic?7:5),tileW-(classic?22:16),tileH-(classic?15:10));
      }
    });
    return {canvas:out,cell:box=>{
      const x=Math.min(3,Math.floor((box.x0+box.x1)/2/tileW));
      const y=Math.floor((box.y0+box.y1)/2/tileH), column=x+(y%bands)*4;
      return {column,end:column<columns?rows[Math.floor(y/bands)]:null,left,pitch,classic:Boolean(classic)};
    }};
  }
  function statusAtlas(image,layout) {
    const {rows,columns,left,pitch}=layout, tileW=210,tileH=92;
    const out=document.createElement('canvas');
    out.width=tileW*4;out.height=tileH*Math.ceil(rows.length*columns/4);
    const ctx=out.getContext('2d',{willReadFrequently:true});
    ctx.fillStyle='#fff';ctx.fillRect(0,0,out.width,out.height);
    const width=pitch*image.width;
    const regions=[];
    rows.forEach((end,r)=>{
      for(let column=0;column<columns;column++){
        const n=r*columns+column,dx=n%4*tileW+10,dy=Math.floor(n/4)*tileH+4;
        const [top,bottom]=layout.bounds?.[r]??[];
        const box=layout.adaptive
          ?[(left+pitch*column)*image.width+width*.30,(top+(bottom-top)*.39)*image.height,width*.40,(bottom-top)*.19*image.height]
          :[(left+pitch*column)*image.width+width*.28,end*image.height-width*.83,width*.38,width*.23];
        regions.push(box);
        ctx.drawImage(image,...box,dx,dy,180,76);
        const crop=ctx.getImageData(dx,dy,180,76);
        for(let i=0;i<crop.data.length;i+=4){
          const p=crop.data[i]*.299+crop.data[i+1]*.587+crop.data[i+2]*.114;
          const tuned=layout.adaptive?125:116;
          crop.data[i]=crop.data[i+1]=crop.data[i+2]=p>tuned?0:255;
        }
        let ink=0;
        for(let i=0;i<crop.data.length;i+=4)if(crop.data[i]===0)ink++;
        if(ink>=crop.width*crop.height*.008)ctx.putImageData(crop,dx,dy);
        else ctx.fillRect(dx,dy,crop.width,crop.height);
      }
    });
    return {canvas:out,regions,cell:box=>{
      const x=Math.floor((box.x0+box.x1)/2/tileW),y=Math.floor((box.y0+box.y1)/2/tileH);
      const n=y*4+x;
      return {column:n%columns,end:rows[Math.floor(n/columns)]};
    }};
  }
  function hasSideBadge(image,spot) {
    const tile=document.createElement('canvas');tile.width=12;tile.height=38;
    const ctx=tile.getContext('2d',{willReadFrequently:true});
    const w=spot.pitch*image.width;
    ctx.drawImage(image,(spot.left+spot.column*spot.pitch)*image.width+w*.74,
      spot.end*image.height-w*1.19,w*.14,w*.40,0,0,12,38);
    const {data}=ctx.getImageData(0,0,12,38);
    let bands=0;
    for(let y=0;y<38;y++){
      let gold=0;
      for(let x=0;x<12;x++){
        const i=(y*12+x)*4,[r,g,b]=data.subarray(i,i+3);
        if(r>155&&g>100&&g<r*.94&&b<g*.79)gold++;
      }
      if(gold>=2)bands++;
    }
    return bands>=7;
  }
  function iconRank(image, spot, stars) {
    if (!Number.isInteger(stars)||stars<1||stars>5||!spot?.end||!spot.classic) return null;
    const slice=document.createElement('canvas');
    slice.width=105;slice.height=15;
    const ctx=slice.getContext('2d',{willReadFrequently:true});
    const w=image.width;
    ctx.drawImage(image,(.169+spot.column*.09)*w,spot.end*image.height-w*.0357,w*.059,w*.014,0,0,105,15);
    const {data}=ctx.getImageData(0,0,105,15);
    const symbols=[];
    for (let j=0;j<stars;j++) {
      let red=0,gold=0;
      const center=Math.round(12+j*19.4);
      for (let x=center-5;x<=center+5;x++) for (let y=3;y<13;y++) {
        const i=4*(y*105+x), r=data[i],g=data[i+1],b=data[i+2];
        if (r>150&&g/r<.61&&b<g*.9) red++;
        if (r>150&&g/r>.65&&g/r<.95&&b<g*.67) gold++;
      }
      if (Math.max(red,gold)<14||Math.min(red,gold)>Math.max(red,gold)*.35) return null;
      symbols.push(red>gold?'R':'G');
    }
    const sequence=symbols.join('');
    return /^R*G*$/.test(sequence) ? sequence.replace(/G/g,'').length : null;
  }
  function badges(image, candidates) {
    const specs=candidates.flatMap(row=>row.spot?.classic ? [
      ...(row.choices?[{row,type:'variant',dx:.001,dy:.050,w:.021,h:.021}]:[]),

    ] : []);
    if (!specs.length) return null;
    const tileW=91,tileH=56, columns=8;
    const atlas=document.createElement('canvas');
    atlas.width=columns*tileW;atlas.height=Math.ceil(specs.length/columns)*tileH;
    const ctx=atlas.getContext('2d');
    ctx.fillStyle='#151515';ctx.fillRect(0,0,atlas.width,atlas.height);
    ctx.filter='grayscale(1) contrast(1.56)';
    for (const [i,{row,dx,dy,w,h}] of specs.entries()) {
      const x=(.145+row.spot.column*.09+dx)*image.width;
      const y=row.spot.end*image.height-dy*image.width;
      ctx.drawImage(image,x,y,w*image.width,h*image.width,i%columns*tileW+9,Math.floor(i/columns)*tileH+6,tileW-18,tileH-12);
    }
    return {canvas:atlas,specFor:box=>specs[Math.floor((box.y0+box.y1)/2/tileH)*columns+Math.floor((box.x0+box.x1)/2/tileW)]};
  }
  return {grid,inferredGrid,paddedViewport,portraitCards,portraitTacticTable,tacticTable,portraitViewport,portraitGrid,atlas,statusAtlas,hasSideBadge,iconRank,badges};
})();
