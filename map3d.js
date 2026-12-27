/* TIES 3D terrain view: plain WebGL, no libraries. Loaded only when the user asks for it.
   The app passes a "scene" in map units (x right, y down); here y becomes depth and z is height.
   scene: {key, width, depth, mpu (metres per unit), buildings:[[[x,y],…]], streets:[{pts,w,color}],
           routes:[{pts,color,on}], markers:[{x,y,color,label,threat}], label} */
(function(){
'use strict';
const VS='attribute vec3 p;attribute vec3 c;uniform mat4 m;varying vec3 v;varying float d;void main(){v=c;gl_Position=m*vec4(p,1.0);d=gl_Position.w;}';
// f: fog distance, so far walls fade into the sky at eye level (huge = no fog)
const FS='precision mediump float;varying vec3 v;varying float d;uniform float a;uniform float f;void main(){vec3 col=mix(v,vec3(.10,.14,.13),clamp(d/f,0.0,0.85));gl_FragColor=vec4(col*a,a);}';
let root,canvas,labels,signs,gl,loc,staticBuf,liveBuf,walkBuf,rayBuf,scene,staticKey,queued=false,cam,boxes=[];
const layers={threats:false,los:false,heat:false},openCards=new Set();
const RANGE=150;   // metres: how far a window is considered
// night mode (and the grayscale option) keep only brightness, so there the levels are told apart by how bright
// they are: the more exposed, the brighter. Width (route) and dashes (blocked lines) carry it without colour too.
const PALETTE={day:{level:['#59c36a','#f0a13c','#ef5b4c'],seen:'#ff4d3d',blocked:'#66736c'},
  mono:{level:['#123b22','#a8a8a8','#ffffff'],seen:'#ffffff',blocked:'#1c1c1c'}};
const LEVEL_WIDTH=[.7,1,1.6];
const palette=()=>/grayscale/.test(document.documentElement.style.filter)?PALETTE.mono:PALETTE.day;
let heat={key:'',step:1,counts:[]},panelHTML='';
// eye-level walk along the chosen route: s = map units walked, yaw/pitch = where the user looks
const eye={on:false,s:0,yaw:0,pitch:0,playing:false,last:0,route:null,key:''};
const SPEED=8;   // metres per second while playing – faster than a soldier, slow enough to follow

const rgb=h=>[1,3,5].map(i=>parseInt(h.slice(i,i+2),16)/255);
function tri(out,a,b,c,col){for(const p of [a,b,c])out.push(p[0],p[1],p[2],col[0],col[1],col[2])}
function quad(out,a,b,c,d,col){tri(out,a,b,c,col);tri(out,a,c,d,col)}

/* ---- geometry ---- */
// ear clipping for a simple polygon (the roofs)
function triangulate(pts){
  let area=0;pts.forEach((p,i)=>{const q=pts[(i+1)%pts.length];area+=p[0]*q[1]-q[0]*p[1]});
  const idx=pts.map((_,i)=>i);if(area<0)idx.reverse();
  const cross=(a,b,c)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
  const inside=(p,a,b,c)=>cross(a,b,p)>=0&&cross(b,c,p)>=0&&cross(c,a,p)>=0;
  const out=[];let guard=idx.length*idx.length;
  while(idx.length>3&&guard-->0){
    let cut=false;
    for(let i=0;i<idx.length;i++){
      const i0=idx[(i+idx.length-1)%idx.length],i1=idx[i],i2=idx[(i+1)%idx.length];
      const a=pts[i0],b=pts[i1],c=pts[i2];
      if(cross(a,b,c)<=0)continue;
      if(idx.some(j=>j!==i0&&j!==i1&&j!==i2&&inside(pts[j],a,b,c)))continue;
      out.push([a,b,c]);idx.splice(i,1);cut=true;break;
    }
    if(!cut)break;
  }
  if(idx.length===3)out.push(idx.map(i=>pts[i]));
  return out;
}
// heights are simulated (the data has footprints only): 2–5 floors, stable per building
function heightOf(p,mpu){
  const s=Math.abs(Math.sin(p[0][0]*12.9898+p[0][1]*78.233))*43758.5453;
  return (2+Math.floor((s-Math.floor(s))*4))*3/mpu;
}
function addBuilding(out,poly,mpu){
  let p=poly;const f=p[0],l=p[p.length-1];
  if(p.length>1&&f[0]===l[0]&&f[1]===l[1])p=p.slice(0,-1);
  if(p.length<3)return;
  const h=heightOf(p,mpu),tone=.85+(h*mpu-6)/60;
  p.forEach((a,i)=>{
    const b=p[(i+1)%p.length],len=Math.hypot(b[0]-a[0],b[1]-a[1])||1;
    // fixed light from the upper left: wall shade depends on its direction
    const lit=.55+.45*Math.abs(((b[1]-a[1])*.8-(b[0]-a[0])*.6)/len);
    const col=[.30*lit*tone,.38*lit*tone,.33*lit*tone];
    wall(out,a,b,h,col);
  });
  const roof=[.36*tone,.46*tone,.40*tone];
  triangulate(p).forEach(t=>tri(out,...t.map(q=>[q[0],h,q[1]]),roof));
}
// a flat strip along a polyline, at height y
function ribbon(out,pts,w,y,col){
  for(let i=1;i<pts.length;i++){
    const a=pts[i-1],b=pts[i],dx=b[0]-a[0],dz=b[1]-a[1],len=Math.hypot(dx,dz);
    if(!len)continue;
    const nx=-dz/len*w/2,nz=dx/len*w/2,ex=dx/len*w/3,ez=dz/len*w/3;
    quad(out,[a[0]-ex+nx,y,a[1]-ez+nz],[b[0]+ex+nx,y,b[1]+ez+nz],[b[0]+ex-nx,y,b[1]+ez-nz],[a[0]-ex-nx,y,a[1]-ez-nz],col);
  }
}
function pole(out,x,z,h,r,col){
  const s=[[x-r,z-r],[x+r,z-r],[x+r,z+r],[x-r,z+r]],dark=col.map(v=>v*.65);
  s.forEach((a,i)=>{const b=s[(i+1)%4];quad(out,[a[0],0,a[1]],[b[0],0,b[1]],[b[0],h,b[1]],[a[0],h,a[1]],i%2?col:dark)});
  quad(out,...s.map(q=>[q[0],h,q[1]]),col);
}
// wall quad, darker at street level so corners and depth read better
function wall(out,a,b,h,col){
  const low=col.map(v=>v*.62),p=[[a[0],0,a[1],low],[b[0],0,b[1],low],[b[0],h,b[1],col],[a[0],h,a[1],col]];
  for(const i of [0,1,2,0,2,3]){const q=p[i];out.push(q[0],q[1],q[2],q[3][0],q[3][1],q[3][2])}
}
function upload(buf,data,usage){gl.bindBuffer(gl.ARRAY_BUFFER,buf);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(data),usage);buf.n=data.length/6}
function buildStatic(){
  const o=[];
  quad(o,[0,-.2,0],[scene.width,-.2,0],[scene.width,-.2,scene.depth],[0,-.2,scene.depth],[.07,.10,.09]);
  scene.streets.forEach(s=>ribbon(o,s.pts,s.w,eye.on?.06/scene.mpu:.2,rgb(s.color)));
  scene.buildings.forEach(b=>addBuilding(o,b,scene.mpu));
  upload(staticBuf,o,gl.STATIC_DRAW);
}
const markerHeight=()=>(eye.on?5:24)/scene.mpu;
function buildLive(){
  const o=[];
  const u=1/scene.mpu;
  scene.routes.forEach((r,i)=>{
    const w=eye.on?(r.on?.9:.5)*u:r.on?5:2.5,y=eye.on?(r.on?.14:.1)*u:.9+(r.on?.3:i*.1);
    if(layers.heat&&eye.route&&r!==current()){
      // the other alternative must not read as an exposure level: thin and dashed
      const m=measure(r.pts),dash=6*u,at=k=>{let j=1;while(j<m.d.length-1&&m.d[j]<k)j++;const t=clamp((k-m.d[j-1])/((m.d[j]-m.d[j-1])||1),0,1),p=m.pts[j-1],q=m.pts[j];return [p[0]+(q[0]-p[0])*t,p[1]+(q[1]-p[1])*t]};
      for(let k=0;k<m.len;k+=dash*2.5)ribbon(o,[at(k),at(Math.min(m.len,k+dash))],w*.4,y,rgb(palette()===PALETTE.mono?'#6e6e6e':r.color));
      return;
    }
    if(!(layers.heat&&r===current()&&eye.route)){ribbon(o,r.pts,w,y,rgb(r.color));return}
    const {step,counts}=exposure(),colors=palette().level;
    counts.forEach((n,k)=>{
      const lv=Math.min(2,n),piece=[along(k*step),along((k+1)*step)];
      ribbon(o,piece,w*LEVEL_WIDTH[lv],y,rgb(colors[lv]));
      // the dark "not seen" piece gets a thin middle line, so the route can still be followed between dark streets
      if(!lv&&palette()===PALETTE.mono)ribbon(o,piece,w*.14,y+.03*u,rgb('#9a9a9a'));
    });
  });
  scene.markers.forEach(m=>pole(o,m.x,m.y,markerHeight(),eye.on?.15*u:1.2,rgb(m.color)));
  upload(liveBuf,o,gl.DYNAMIC_DRAW);
}

/* ---- sight lines: footprints only, heights ignored ---- */
const current=()=>scene.routes.find(x=>x.on)||scene.routes[0];
function boxesOf(list){return list.map(p=>{const xs=p.map(q=>q[0]),ys=p.map(q=>q[1]);return [Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)]})}
// does a footprint cross the line from a window (a) to a point (b)? The window's own wall (first 3 m) is ignored
function blocked(a,b){
  const dx=b[0]-a[0],dy=b[1]-a[1],t0=3/scene.mpu/(Math.hypot(dx,dy)||1);
  const x1=Math.min(a[0],b[0]),x2=Math.max(a[0],b[0]),y1=Math.min(a[1],b[1]),y2=Math.max(a[1],b[1]);
  return scene.buildings.some((p,k)=>{
    const box=boxes[k];
    if(box[0]>x2||box[2]<x1||box[1]>y2||box[3]<y1)return false;
    return p.some((s,i)=>{
      const e=p[(i+1)%p.length],ex=e[0]-s[0],ey=e[1]-s[1],den=dx*ey-dy*ex;
      if(!den)return false;
      const t=((s[0]-a[0])*ey-(s[1]-a[1])*ex)/den,v=((s[0]-a[0])*dy-(s[1]-a[1])*dx)/den;
      return t>t0&&t<1&&v>=0&&v<=1;
    });
  });
}
function sight(at){
  return scene.windows.filter(w=>Math.hypot(w.x-at[0],w.y-at[1])*scene.mpu<=RANGE)
    .map(w=>({w,clear:!blocked([w.x,w.y],at)}));
}
// how many windows see each 4 m piece of the route
function exposure(){
  const key=eye.key+JSON.stringify(scene.windows);
  if(key!==heat.key){
    const step=4/scene.mpu,counts=[];
    for(let s=0;s<eye.route.len;s+=step)counts.push(sight(along(s+step/2)).filter(v=>v.clear).length);
    heat={key,step,counts};
  }
  return heat;
}
function beam(out,a,b,w,col){
  const dx=b[0]-a[0],dz=b[2]-a[2],len=Math.hypot(dx,dz)||1,nx=-dz/len*w/2,nz=dx/len*w/2;
  quad(out,[a[0]+nx,a[1],a[2]+nz],[b[0]+nx,b[1],b[2]+nz],[b[0]-nx,b[1],b[2]-nz],[a[0]-nx,a[1],a[2]-nz],col);
  quad(out,[a[0],a[1]+w/2,a[2]],[b[0],b[1]+w/2,b[2]],[b[0],b[1]-w/2,b[2]],[a[0],a[1]-w/2,a[2]],col);
}
function buildRays(){
  const o=[];
  if(layers.los&&eye.route){
    const u=1/scene.mpu,at=along(eye.s),to=[at[0],.4*u,at[1]],width=eye.on?.16*u:1;
    const pal=palette();
    sight(at).forEach(({w,clear})=>{
      const col=rgb(clear?pal.seen:pal.blocked),h=5*u,r=(eye.on?.5:2.5*u)*u,from=[w.x,h,w.y];
      if(clear)beam(o,from,to,width,col);
      else{
        // a blocked line is dashed: 3 m on, 3 m off
        const n=Math.max(1,Math.round(Math.hypot(w.x-at[0],w.y-at[1])*scene.mpu/3));
        const p=k=>from.map((v,i)=>v+(to[i]-v)*k/n);
        for(let k=0;k<n;k+=2)beam(o,p(k),p(k+1),width*.7,col);
      }
      beam(o,[w.x-r,h,w.y],[w.x+r,h,w.y],r*2,col);
    });
    if(!eye.on)pole(o,at[0],at[1],14*u,1.6,rgb('#f4f7ea'));
  }
  upload(rayBuf,o,gl.DYNAMIC_DRAW);
}

/* ---- camera ---- */
function matrix(){
  if(eye.on){
    const at=along(eye.s),h=heading(eye.s)+eye.yaw,u=1/scene.mpu;
    const from=[at[0],1.7*u,at[1]];
    const to=[from[0]+Math.sin(h)*Math.cos(eye.pitch),from[1]+Math.sin(eye.pitch),from[2]+Math.cos(h)*Math.cos(eye.pitch)];
    return lookAt(from,to,.3*u,900*u,.55);
  }
  const {az,el,dist,x,z}=cam;
  return lookAt([x+dist*Math.cos(el)*Math.sin(az),dist*Math.sin(el),z+dist*Math.cos(el)*Math.cos(az)],[x,0,z],dist*.05,dist*8,.35);
}
function lookAt(from,to,near,far,half){
  const asp=canvas.width/canvas.height;
  const norm=v=>{const l=Math.hypot(...v)||1;return v.map(n=>n/l)};
  const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
  const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
  const f=norm([from[0]-to[0],from[1]-to[1],from[2]-to[2]]),r=norm(cross([0,1,0],f)),u=cross(f,r);
  const view=[r[0],u[0],f[0],0, r[1],u[1],f[1],0, r[2],u[2],f[2],0, -dot(r,from),-dot(u,from),-dot(f,from),1];
  const t=1/Math.tan(half);
  const proj=[t/asp,0,0,0, 0,t,0,0, 0,0,(far+near)/(near-far),-1, 0,0,2*far*near/(near-far),0];
  const m=new Array(16);
  for(let c=0;c<4;c++)for(let k=0;k<4;k++){let s=0;for(let j=0;j<4;j++)s+=proj[j*4+k]*view[c*4+j];m[c*4+k]=s}
  return m;
}
function screen(m,x,y,z){
  const w=m[3]*x+m[7]*y+m[11]*z+m[15];
  if(w<=0)return null;
  return [((m[0]*x+m[4]*y+m[8]*z+m[12])/w+1)/2*canvas.clientWidth,(1-(m[1]*x+m[5]*y+m[9]*z+m[13])/w)/2*canvas.clientHeight];
}

/* ---- eye-level walk ---- */
function measure(pts){const d=[0];for(let i=1;i<pts.length;i++)d.push(d[i-1]+Math.hypot(pts[i][0]-pts[i-1][0],pts[i][1]-pts[i-1][1]));return {pts,d,len:d[d.length-1]}}
function along(s){
  const {pts,d,len}=eye.route;s=clamp(s,0,len);
  let i=1;while(i<d.length-1&&d[i]<s)i++;
  const k=(s-d[i-1])/((d[i]-d[i-1])||1),a=pts[i-1],b=pts[i];
  return [a[0]+(b[0]-a[0])*k,a[1]+(b[1]-a[1])*k];
}
// look about 9 m ahead, so turns are smooth
function heading(s){
  const ahead=9/scene.mpu,from=Math.min(s,eye.route.len-ahead),a=along(from),b=along(from+ahead);
  return Math.atan2(b[0]-a[0],b[1]-a[1]);
}
const dirOf=(a,b)=>Math.atan2(b[0]-a[0],b[1]-a[1]);
function streetAt([x,y]){
  let best=Infinity,name='';
  scene.streets.forEach(s=>{
    if(!s.name||s.name==='סמטת חיבור')return;
    for(let i=1;i<s.pts.length;i++){
      const a=s.pts[i-1],b=s.pts[i],dx=b[0]-a[0],dy=b[1]-a[1];
      const k=clamp(((x-a[0])*dx+(y-a[1])*dy)/((dx*dx+dy*dy)||1),0,1),d=Math.hypot(x-a[0]-dx*k,y-a[1]-dy*k);
      if(d<best){best=d;name=s.name}
    }
  });
  return name;
}
// turns along the route: where the direction changes by more than 40° over 12 m on each side
function findTurns(){
  const u=1/scene.mpu,span=12*u,found=[];
  let group=null;
  for(let s=4*u;s<eye.route.len-4*u;s+=2*u){
    let d=dirOf(along(s),along(s+span))-dirOf(along(s-span),along(s));
    d=Math.atan2(Math.sin(d),Math.cos(d));
    if(Math.abs(d)>.7){if(!group||Math.abs(d)>Math.abs(group.d))group={s,d}}
    else if(group){found.push(group);group=null}
  }
  if(group)found.push(group);
  return found.map(t=>({...t,name:streetAt(along(t.s+15*u))}));
}
function inBuilding([x,y]){
  return scene.buildings.some(p=>{
    let inside=false;
    for(let i=0,j=p.length-1;i<p.length;j=i++){
      const [ax,ay]=p[i],[bx,by]=p[j];
      if((ay>y)!==(by>y)&&x<(bx-ax)*(y-ay)/(by-ay)+ax)inside=!inside;
    }
    return inside;
  });
}
const $=s=>root.querySelector(s);
function setRoute(){
  const r=scene.routes.find(x=>x.on)||scene.routes[0];
  const key=r?scene.key+JSON.stringify(r.pts):'';
  if(key===eye.key)return;
  eye.key=key;eye.route=r?measure(r.pts):null;eye.s=0;eye.yaw=eye.pitch=0;eye.playing=false;
  if(!r)return;
  eye.turns=findTurns();
  // small overview map for orientation
  const xs=r.pts.map(p=>p[0]),ys=r.pts.map(p=>p[1]),pad=30/scene.mpu;
  const x=Math.min(...xs)-pad,y=Math.min(...ys)-pad,w=Math.max(...xs)-x+pad,h=Math.max(...ys)-y+pad,k=Math.max(w,h)/100;
  $('.mini3d').setAttribute('viewBox',`${x} ${y} ${w} ${h}`);
  $('.mini3d').innerHTML=`<polyline points="${r.pts.join(' ')}" fill="none" stroke="${r.color}" stroke-width="${3*k}"/>`+
    scene.markers.filter(m=>m.threat).map(m=>`<circle cx="${m.x}" cy="${m.y}" r="${3*k}" fill="${m.color}"/>`).join('')+
    `<path d="M0 ${-8*k}L${5*k} ${6*k}L${-5*k} ${6*k}Z" fill="#f4f7ea" stroke="#0c110f" stroke-width="${k}"/>`;
}
function sync(){
  const can=!!eye.route,toggle=$('[data-eye="toggle"]');
  toggle.disabled=!can;toggle.setAttribute('aria-pressed',String(eye.on));
  toggle.textContent=!can?'מבט מגובה העיניים – זמין כשיש חלופות':eye.on?'חזרה למבט מלמעלה':'מבט מגובה העיניים';
  const bar=can&&(eye.on||layers.los);
  $('.eye3d').hidden=$('.eyehelp').hidden=!bar;$('.mini3d').toggleAttribute('hidden',!eye.on);
  $('.stage3d').classList.toggle('walking',bar);
  $('.tog3d').hidden=!can;
  root.querySelectorAll('[data-layer]').forEach(b=>b.setAttribute('aria-pressed',String(layers[b.dataset.layer])));
  root.querySelectorAll('[data-cam="up"],[data-cam="down"],[data-cam="in"],[data-cam="out"]').forEach(b=>b.hidden=eye.on);
  if(!can){$('.nav3d').hidden=$('.threats3d').hidden=true;return}
  const len=eye.route.len,m=v=>Math.round(v*scene.mpu);
  info();panel();
  $('[data-eye="pos"]').value=Math.round(eye.s/len*1000);
  $('.eyenote').textContent=`${m(eye.s)} מ׳ מתוך ${m(len)}`;
  const play=$('[data-eye="play"]');
  play.hidden=matchMedia('(prefers-reduced-motion: reduce)').matches;
  play.textContent=eye.playing?'עצור':'הליכה';
  if(!eye.on)return;
  const at=along(eye.s),deg=180-(heading(eye.s)+eye.yaw)*180/Math.PI;
  $('.mini3d').lastElementChild.setAttribute('transform',`translate(${at[0]} ${at[1]}) rotate(${deg})`);
}
// the navigation box: next turn, current street, who can see this spot
function info(){
  const u=1/scene.mpu,at=along(eye.s);
  $('.nav3d').hidden=!(eye.on||layers.los||layers.heat);
  $('.turn3d').hidden=$('.street3d').hidden=!eye.on;
  $('.legend3d').hidden=!layers.heat;
  $('.legend3d').querySelectorAll('i').forEach((el,i)=>el.style.background=palette().level[i]);
  $('.inb3d').hidden=!(eye.on&&inBuilding(at));
  if(eye.on){
    const next=eye.turns.find(t=>t.s>eye.s-2*u),left=(eye.route.len-eye.s)*scene.mpu;
    const d=next?Math.max(0,Math.round((next.s-eye.s)*scene.mpu/5)*5):Math.round(left);
    const side=next&&(next.d>0?'שמאלה':'ימינה'),slight=next&&Math.abs(next.d)<1.1;
    const [arrow,dist,what]=left<3?['⚑','הגעת ליעד','']
      :!next?['↑',`${d} מ׳`,'ישר עד היעד']
      :[next.d>0?(slight?'↖':'↰'):(slight?'↗':'↱'),d?`בעוד ${d} מ׳`:'עכשיו',`${slight?'פנייה קלה':'פנייה'} ${side}${next.name?' · '+next.name:''}`];
    $('.arrow3d').textContent=arrow;$('.dist3d').textContent=dist;$('.what3d').textContent=what;
    $('.street3d').textContent=`כעת: ${streetAt(at)}`;
  }
  const exp=$('.exp3d');
  exp.hidden=!layers.los;
  if(layers.los){
    const h=heading(eye.s)+eye.yaw,open=sight(at).filter(v=>v.clear);
    const where=open.map(v=>{
      let a=dirOf(at,[v.w.x,v.w.y])-h;a=Math.atan2(Math.sin(a),Math.cos(a));
      return Math.abs(a)<.8?'מלפנים':Math.abs(a)>2.35?'מאחור':a>0?'משמאל':'מימין';
    });
    exp.textContent=open.length?`נראה מ־${open.length} חלונות: ${[...new Set(where)].join(', ')}`:'לא נראה מאף חלון ברשימה';
    exp.style.color=open.length?'#ff8a7d':'#9fe0a8';
  }
}
// threat cards in the order they are reached
function panel(){
  const box=$('.threats3d'),cards=(current()||{}).cards||[];
  box.hidden=!layers.threats;
  if(box.hidden)return;
  const html='<h3>איומים לפי סדר ההגעה</h3>'+(cards.map((c,i)=>
    `<details data-id="${c.id}"><summary>${i+1}. (${c.g}) ${c.title}<span class="d"></span></summary>${c.body}</details>`).join('')||'<p>אין איומים רשומים על הציר הזה.</p>');
  if(html!==panelHTML){
    panelHTML=html;box.innerHTML=html;
    box.querySelectorAll('details').forEach(d=>{
      d.open=openCards.has(d.dataset.id);
      d.addEventListener('toggle',()=>d.open?openCards.add(d.dataset.id):openCards.delete(d.dataset.id));
    });
  }
  const total=eye.route.len*scene.mpu,here=eye.s*scene.mpu;
  box.querySelectorAll('.d').forEach((el,i)=>{
    const from=cards[i].from*total,to=cards[i].to*total;
    el.textContent=here<from-1?`בעוד ${Math.round(from-here)} מ׳`:here<=to?'אתה באזור האיום':'מאחוריך';
  });
}
function moveTo(s){eye.s=clamp(s,0,eye.route.len);if(eye.s>=eye.route.len)eye.playing=false;buildRays();sync();request()}
function tick(t){
  if(!eye.playing||!eye.on||root.hidden){eye.playing=false;return}
  const dt=Math.min(.1,(t-eye.last)/1000);eye.last=t;
  moveTo(eye.s+SPEED*dt/scene.mpu);
  if(eye.playing)requestAnimationFrame(tick);
}
function play(){
  eye.playing=!eye.playing;
  if(eye.playing){
    if(eye.s>=eye.route.len)eye.s=0;
    eye.last=performance.now();requestAnimationFrame(tick);
  }
  sync();
}
function setEye(on){
  eye.on=on&&!!eye.route;eye.playing=false;eye.yaw=eye.pitch=0;
  buildStatic();buildLive();buildRays();
  if(walkBuf.n&&eye.on)upload(walkBuf,[],gl.DYNAMIC_DRAW);
  sync();request();
}

/* ---- drawing: only when something changed ---- */
function request(){if(!queued){queued=true;requestAnimationFrame(draw)}}
function bind(buf){
  gl.bindBuffer(gl.ARRAY_BUFFER,buf);
  gl.vertexAttribPointer(loc.p,3,gl.FLOAT,false,24,0);
  gl.vertexAttribPointer(loc.c,3,gl.FLOAT,false,24,12);
}
function draw(){
  queued=false;
  if(!scene||root.hidden)return;
  if(!sizeCanvas())return;
  const w=canvas.clientWidth,h=canvas.clientHeight;
  const m=matrix();
  gl.viewport(0,0,canvas.width,canvas.height);
  if(eye.on)gl.clearColor(.10,.14,.13,1);else gl.clearColor(.04,.06,.05,1);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
  gl.uniformMatrix4fv(loc.m,false,new Float32Array(m));
  gl.enable(gl.DEPTH_TEST);gl.disable(gl.BLEND);gl.uniform1f(loc.a,1);gl.uniform1f(loc.f,eye.on?220/scene.mpu:1e9);
  for(const b of [staticBuf,liveBuf,walkBuf,rayBuf])if(b.n){bind(b);gl.drawArrays(gl.TRIANGLES,0,b.n)}
  // faint second pass without depth: the route stays readable behind buildings
  gl.disable(gl.DEPTH_TEST);gl.enable(gl.BLEND);gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA);gl.uniform1f(loc.a,eye.on?.15:.3);
  for(const b of [liveBuf,walkBuf,rayBuf])if(b.n){bind(b);gl.drawArrays(gl.TRIANGLES,0,b.n)}
  const els=labels.children;
  const at=eye.on?along(eye.s):null;
  scene.markers.forEach((mk,i)=>{
    const s=screen(m,mk.x,markerHeight(),mk.y),el=els[i];
    const dist=at?Math.hypot(mk.x-at[0],mk.y-at[1])*scene.mpu:0;
    el.hidden=!s||s[0]<0||s[0]>w||s[1]<0||s[1]>h||dist>150;
    el.textContent=at?`${mk.label} · ${Math.round(dist)} מ׳`:mk.label;
    if(!el.hidden)el.style.transform=`translate(${s[0]}px,${s[1]}px) translate(-50%,-100%)`;
  });
  // street signs: the nearest one of each street at eye level, the longest segment from above
  const best={};
  scene.signs.forEach(g=>{
    const rank=at?Math.hypot(g.x-at[0],g.y-at[1])*scene.mpu:-g.len;
    if(at&&rank>90)return;
    const s=screen(m,g.x,(at?3:6)/scene.mpu,g.y);
    if(!s||s[0]<0||s[0]>w||s[1]<0||s[1]>h)return;
    if(!best[g.name]||rank<best[g.name].rank)best[g.name]={rank,s,name:g.name};
  });
  // nearest or longest first; drop a sign that would cover one already placed or a threat label
  const taken=scene.markers.map((mk,i)=>els[i].hidden?null:screen(m,mk.x,markerHeight(),mk.y)).filter(Boolean);
  const clear=Object.values(best).sort((a,b)=>a.rank-b.rank).filter(b=>{
    if(taken.some(p=>Math.abs(p[0]-b.s[0])<85&&Math.abs(p[1]-b.s[1])<22))return false;
    taken.push(b.s);return true;
  });
  signs.replaceChildren(...clear.map(b=>{
    const el=document.createElement('span');el.textContent=b.name;
    el.style.transform=`translate(${b.s[0]}px,${b.s[1]}px) translate(-50%,-50%)`;return el;
  }));
}

/* ---- input ---- */
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
function zoom(f){if(eye.on)return;cam.dist=clamp(cam.dist*f,scene.width*.12,scene.width*2);request()}
function rotate(da,de){
  if(eye.on){eye.yaw-=da;eye.pitch=clamp(eye.pitch-de,-.5,.8);sync();request();return}
  cam.az+=da;cam.el=clamp(cam.el+de,.12,1.5);request()}
function pan(dx,dy){
  if(eye.on)return;
  const k=cam.dist*.7/canvas.clientHeight,c=Math.cos(cam.az),s=Math.sin(cam.az);
  cam.x=clamp(cam.x-(dx*c+dy*s)*k,0,scene.width);
  cam.z=clamp(cam.z-(-dx*s+dy*c)*k,0,scene.depth);request();
}
function sizeCanvas(){
  const w=canvas.clientWidth,h=canvas.clientHeight,d=Math.min(2,devicePixelRatio||1);
  if(!w||!h)return false;
  if(canvas.width!==Math.round(w*d)||canvas.height!==Math.round(h*d)){canvas.width=Math.round(w*d);canvas.height=Math.round(h*d)}
  return true;
}
// look at the chosen route (or the two ends) and stand far enough back to see both ends
function home(){
  if(eye.on){eye.yaw=eye.pitch=0;sync();request();return}
  const ends=scene.markers.slice(0,2).map(m=>[m.x,m.y]);
  const pts=(scene.routes.find(r=>r.on)||{}).pts||ends;
  const mid=a=>(Math.min(...a)+Math.max(...a))/2;
  cam={az:0,el:.75,dist:scene.width*.85,x:mid(pts.map(p=>p[0])),z:mid(pts.map(p=>p[1]))};
  if(sizeCanvas()){
    const inside=([x,y])=>{const s=screen(matrix(),x,markerHeight(),y);return s&&s[0]>30&&s[0]<canvas.clientWidth-30&&s[1]>20&&s[1]<canvas.clientHeight};
    while(cam.dist<scene.width*2&&!ends.every(inside))cam.dist*=1.08;
  }
  request();
}
function listen(){
  const down=new Map();
  canvas.addEventListener('pointerdown',e=>{canvas.setPointerCapture(e.pointerId);down.set(e.pointerId,[e.clientX,e.clientY])});
  const up=e=>down.delete(e.pointerId);
  canvas.addEventListener('pointerup',up);canvas.addEventListener('pointercancel',up);
  canvas.addEventListener('pointermove',e=>{
    const prev=down.get(e.pointerId);if(!prev)return;
    const now=[e.clientX,e.clientY];
    if(down.size===2){
      const other=[...down].find(([id])=>id!==e.pointerId)[1];
      const before=Math.hypot(prev[0]-other[0],prev[1]-other[1]),after=Math.hypot(now[0]-other[0],now[1]-other[1]);
      if(after)zoom(before/after);
      pan((now[0]-prev[0])/2,(now[1]-prev[1])/2);
    }else if(e.shiftKey||e.buttons&2)pan(now[0]-prev[0],now[1]-prev[1]);
    else rotate(-(now[0]-prev[0])*.008,(now[1]-prev[1])*.006);
    down.set(e.pointerId,now);
  });
  canvas.addEventListener('contextmenu',e=>e.preventDefault());
  canvas.addEventListener('wheel',e=>{e.preventDefault();zoom(e.deltaY>0?1.12:.89)},{passive:false});
  const keys={ArrowLeft:()=>rotate(-.15,0),ArrowRight:()=>rotate(.15,0),ArrowUp:()=>rotate(0,.1),ArrowDown:()=>rotate(0,-.1),
    '+':()=>zoom(.85),'=':()=>zoom(.85),'-':()=>zoom(1.18),Home:home};
  canvas.addEventListener('keydown',e=>{
    // at eye level up/down walk along the route
    const walk=eye.on&&{ArrowUp:5,ArrowDown:-5}[e.key];
    if(walk){e.preventDefault();eye.playing=false;moveTo(eye.s+walk/scene.mpu)}
    else if(keys[e.key]){e.preventDefault();keys[e.key]()}
  });
  $('[data-eye="toggle"]').addEventListener('click',()=>setEye(!eye.on));
  root.querySelectorAll('[data-layer]').forEach(b=>b.addEventListener('click',()=>{
    layers[b.dataset.layer]=!layers[b.dataset.layer];buildLive();buildRays();sync();request();
  }));
  $('[data-eye="play"]').addEventListener('click',play);
  $('[data-eye="back"]').addEventListener('click',()=>{eye.playing=false;moveTo(eye.s-15/scene.mpu)});
  $('[data-eye="fwd"]').addEventListener('click',()=>{eye.playing=false;moveTo(eye.s+15/scene.mpu)});
  $('[data-eye="pos"]').addEventListener('input',e=>{eye.playing=false;moveTo(e.target.value/1000*eye.route.len)});
  root.querySelectorAll('[data-cam]').forEach(b=>b.addEventListener('click',()=>
    ({in:()=>zoom(.8),out:()=>zoom(1.25),left:()=>rotate(-.4,0),right:()=>rotate(.4,0),up:()=>rotate(0,.2),down:()=>rotate(0,-.2),home})[b.dataset.cam]()));
  new ResizeObserver(request).observe(root);
}
function init(el){
  root=el;canvas=el.querySelector('canvas');labels=el.querySelector('.labels3d');signs=el.querySelector('.signs3d');
  gl=canvas.getContext('webgl',{antialias:true});
  if(!gl)return false;
  const prog=gl.createProgram();
  [[gl.VERTEX_SHADER,VS],[gl.FRAGMENT_SHADER,FS]].forEach(([t,src])=>{const s=gl.createShader(t);gl.shaderSource(s,src);gl.compileShader(s);gl.attachShader(prog,s)});
  gl.linkProgram(prog);
  if(!gl.getProgramParameter(prog,gl.LINK_STATUS))return false;
  gl.useProgram(prog);
  loc={f:gl.getUniformLocation(prog,'f'),p:gl.getAttribLocation(prog,'p'),c:gl.getAttribLocation(prog,'c'),m:gl.getUniformLocation(prog,'m'),a:gl.getUniformLocation(prog,'a')};
  gl.enableVertexAttribArray(loc.p);gl.enableVertexAttribArray(loc.c);
  staticBuf=gl.createBuffer();liveBuf=gl.createBuffer();walkBuf=gl.createBuffer();walkBuf.n=0;rayBuf=gl.createBuffer();rayBuf.n=0;
  listen();
  // redraw when the display mode changes
  new MutationObserver(()=>{if(scene){buildLive();buildRays();sync();request()}})
    .observe(document.documentElement,{attributes:true,attributeFilter:['class','style']});
  return true;
}

window.TIES3D={
  // returns false when WebGL is unavailable
  show(el,next){
    if(!gl&&!init(el))return false;
    const moved=!scene||staticKey!==next.key;
    scene=next;
    if(moved)boxes=boxesOf(next.buildings);
    setRoute();
    const was=eye.on;
    if(!eye.route)eye.on=false;
    if(moved||was!==eye.on){staticKey=next.key;buildStatic()}
    buildLive();buildRays();
    labels.replaceChildren(...next.markers.map(m=>{
      const s=document.createElement('span');s.textContent=m.label;s.style.borderColor=m.color;
      if(m.threat){s.dataset.threat=m.threat;s.className='hit'}
      return s;
    }));
    canvas.setAttribute('aria-label',next.label);
    sync();
    if(moved&&!eye.on)home();else request();
    return true;
  },
  // position of the moving force, or null
  walker(at){
    if(!gl||!scene)return;
    if(eye.on||(!at&&!walkBuf.n))return;
    const o=[];
    if(at){pole(o,at.x,at.y,8/scene.mpu,2.2,rgb('#b9c96b'));pole(o,at.x,at.y,14/scene.mpu,1,rgb('#f4f7ea'))}
    upload(walkBuf,o,gl.DYNAMIC_DRAW);request();
  }
};
})();
