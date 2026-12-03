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
  function wideGrid(image) {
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
        return points[0];
      };
      const top=boundary(h*start);
      if(top==null)continue;
      for(let center=top+step*w;center<h*.91;center+=step*w) {
        const end=boundary(center);
        if(end!=null)rows.push(end/h);
      }
      if(rows.length)return {rows,...profile};
    }
    return null;
  }
  function grid(image) {
    if (image.width/image.height<2.25) return wideGrid(image);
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
  function atlas(image,layout,skip=new Set()) {
    const {rows,columns,left,pitch,classic}=layout;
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
        const x=(left+pitch*(column+(classic?1/6:.25)))*image.width;
        const offset=classic?.026:pitch*.145;
        const y=end*image.height-image.width*offset;
        const tx=column%4*tileW, ty=(j*bands+Math.floor(column/4))*tileH;
        ctx.drawImage(image,x,y,image.width*(classic?.068:pitch*.70),image.width*(classic?.020:pitch*.132),tx+(classic?9:8),ty+(classic?7:5),tileW-(classic?22:16),tileH-(classic?15:10));
      }
    });
    return {canvas:out,cell:box=>{
      const x=Math.min(3,Math.floor((box.x0+box.x1)/2/tileW));
      const y=Math.floor((box.y0+box.y1)/2/tileH), column=x+(y%bands)*4;
      return {column,end:column<columns?rows[Math.floor(y/bands)]:null,left,pitch,classic:Boolean(classic)};
    }};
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
  return {grid,atlas,iconRank,badges};
})();
