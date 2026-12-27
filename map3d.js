/* TIES 3D terrain view: plain WebGL, no libraries. Loaded only when the user asks for it.
   The app passes a "scene" in map units (x right, y down); here y becomes depth and z is height.
   scene: {key, width, depth, mpu (metres per unit), buildings:[[[x,y],…]], streets:[{pts,w,color}],
           routes:[{pts,color,on}], markers:[{x,y,color,label,threat}], label} */
(function(){
'use strict';
const VS='attribute vec3 p;attribute vec3 c;uniform mat4 m;varying vec3 v;void main(){v=c;gl_Position=m*vec4(p,1.0);}';
const FS='precision mediump float;varying vec3 v;uniform float a;void main(){gl_FragColor=vec4(v*a,a);}';
let root,canvas,labels,gl,loc,staticBuf,liveBuf,walkBuf,scene,staticKey,queued=false,cam,walker=null;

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
    quad(out,[a[0],0,a[1]],[b[0],0,b[1]],[b[0],h,b[1]],[a[0],h,a[1]],col);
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
function upload(buf,data,usage){gl.bindBuffer(gl.ARRAY_BUFFER,buf);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(data),usage);buf.n=data.length/6}
function buildStatic(){
  const o=[];
  quad(o,[0,-.2,0],[scene.width,-.2,0],[scene.width,-.2,scene.depth],[0,-.2,scene.depth],[.07,.10,.09]);
  scene.streets.forEach(s=>ribbon(o,s.pts,s.w,.2,rgb(s.color)));
  scene.buildings.forEach(b=>addBuilding(o,b,scene.mpu));
  upload(staticBuf,o,gl.STATIC_DRAW);
}
const markerHeight=()=>24/scene.mpu;
function buildLive(){
  const o=[];
  scene.routes.forEach((r,i)=>ribbon(o,r.pts,r.on?5:2.5,.9+(r.on?.3:i*.1),rgb(r.color)));
  scene.markers.forEach(m=>pole(o,m.x,m.y,markerHeight(),1.2,rgb(m.color)));
  upload(liveBuf,o,gl.DYNAMIC_DRAW);
}

/* ---- camera ---- */
function matrix(){
  const {az,el,dist,x,z}=cam,asp=canvas.width/canvas.height;
  const eye=[x+dist*Math.cos(el)*Math.sin(az),dist*Math.sin(el),z+dist*Math.cos(el)*Math.cos(az)];
  const norm=v=>{const l=Math.hypot(...v)||1;return v.map(n=>n/l)};
  const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
  const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
  const f=norm([eye[0]-x,eye[1],eye[2]-z]),r=norm(cross([0,1,0],f)),u=cross(f,r);
  const view=[r[0],u[0],f[0],0, r[1],u[1],f[1],0, r[2],u[2],f[2],0, -dot(r,eye),-dot(u,eye),-dot(f,eye),1];
  const near=dist*.05,far=dist*8,t=1/Math.tan(.35);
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
  gl.clearColor(.04,.06,.05,1);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
  gl.uniformMatrix4fv(loc.m,false,new Float32Array(m));
  gl.enable(gl.DEPTH_TEST);gl.disable(gl.BLEND);gl.uniform1f(loc.a,1);
  for(const b of [staticBuf,liveBuf,walkBuf])if(b.n){bind(b);gl.drawArrays(gl.TRIANGLES,0,b.n)}
  // faint second pass without depth: the route stays readable behind buildings
  gl.disable(gl.DEPTH_TEST);gl.enable(gl.BLEND);gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA);gl.uniform1f(loc.a,.3);
  for(const b of [liveBuf,walkBuf])if(b.n){bind(b);gl.drawArrays(gl.TRIANGLES,0,b.n)}
  const els=labels.children;
  scene.markers.forEach((mk,i)=>{
    const s=screen(m,mk.x,markerHeight(),mk.y),el=els[i];
    el.hidden=!s||s[0]<0||s[0]>w||s[1]<0||s[1]>h;
    if(!el.hidden)el.style.transform=`translate(${s[0]}px,${s[1]}px) translate(-50%,-100%)`;
  });
}

/* ---- input ---- */
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
function zoom(f){cam.dist=clamp(cam.dist*f,scene.width*.12,scene.width*2);request()}
function rotate(da,de){cam.az+=da;cam.el=clamp(cam.el+de,.12,1.5);request()}
function pan(dx,dy){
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
  canvas.addEventListener('keydown',e=>{if(keys[e.key]){e.preventDefault();keys[e.key]()}});
  root.querySelectorAll('[data-cam]').forEach(b=>b.addEventListener('click',()=>
    ({in:()=>zoom(.8),out:()=>zoom(1.25),left:()=>rotate(-.4,0),right:()=>rotate(.4,0),up:()=>rotate(0,.2),down:()=>rotate(0,-.2),home})[b.dataset.cam]()));
  new ResizeObserver(request).observe(root);
}
function init(el){
  root=el;canvas=el.querySelector('canvas');labels=el.querySelector('.labels3d');
  gl=canvas.getContext('webgl',{antialias:true});
  if(!gl)return false;
  const prog=gl.createProgram();
  [[gl.VERTEX_SHADER,VS],[gl.FRAGMENT_SHADER,FS]].forEach(([t,src])=>{const s=gl.createShader(t);gl.shaderSource(s,src);gl.compileShader(s);gl.attachShader(prog,s)});
  gl.linkProgram(prog);
  if(!gl.getProgramParameter(prog,gl.LINK_STATUS))return false;
  gl.useProgram(prog);
  loc={p:gl.getAttribLocation(prog,'p'),c:gl.getAttribLocation(prog,'c'),m:gl.getUniformLocation(prog,'m'),a:gl.getUniformLocation(prog,'a')};
  gl.enableVertexAttribArray(loc.p);gl.enableVertexAttribArray(loc.c);
  staticBuf=gl.createBuffer();liveBuf=gl.createBuffer();walkBuf=gl.createBuffer();walkBuf.n=0;
  listen();
  return true;
}

window.TIES3D={
  // returns false when WebGL is unavailable
  show(el,next){
    if(!gl&&!init(el))return false;
    const moved=!scene||staticKey!==next.key;
    scene=next;
    if(moved){staticKey=next.key;buildStatic()}
    buildLive();
    labels.replaceChildren(...next.markers.map(m=>{
      const s=document.createElement('span');s.textContent=m.label;s.style.borderColor=m.color;
      if(m.threat){s.dataset.threat=m.threat;s.className='hit'}
      return s;
    }));
    canvas.setAttribute('aria-label',next.label);
    if(moved)home();else request();
    return true;
  },
  // position of the moving force, or null
  walker(at){
    if(!gl||!scene)return;
    if(!at&&!walkBuf.n)return;
    const o=[];
    if(at){pole(o,at.x,at.y,8/scene.mpu,2.2,rgb('#b9c96b'));pole(o,at.x,at.y,14/scene.mpu,1,rgb('#f4f7ea'))}
    upload(walkBuf,o,gl.DYNAMIC_DRAW);request();
  }
};
})();
