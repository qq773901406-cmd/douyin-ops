// Metres, +Y up. Each prototype is a single, opaque, vertex-coloured mesh.
// Cloning a Group reuses both its geometry and the kit's shared material.
export function createLandKit(THREE, map='coast') {
  const { sin, cos, PI, pow, max } = Math;
  const tau = 2 * PI;
  let state = 81559;
  const random = () => ((state = Math.imul(state, 1664525) + 1013904223 >>> 0) / 4294967296);
  const between = (a, b) => a + random() * (b - a);
  const choose = list => list[Math.floor(random() * list.length)];
  const offset = ([x, y, z], a, d, dy, side = 0) =>
    [x + d * cos(a) - side * sin(a), y + dy, z + d * sin(a) + side * cos(a)];
  const palette = new Map();
  function tint(hex, light = 1) {
    if (!palette.has(hex)) palette.set(hex, new THREE.Color(hex).toArray());
    const c = palette.get(hex);
    return light === 1 ? c : [c[0] * light, c[1] * light, c[2] * light];
  }
  const material = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
  const positions = [], colours = [];
  function tri(a, b, c, ca, cb = ca, cc = ca) {
    positions.push(...a, ...b, ...c);
    colours.push(...ca, ...cb, ...cc);
  }
  function quad(a, b, c, d, bottom, top = bottom) {
    tri(a, b, d, bottom, bottom, top);
    tri(b, c, d, bottom, top, top);
  }
  function model(name, build) {
    positions.length = colours.length = 0;
    build();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(colours, 3));
    g.computeVertexNormals();
    g.computeBoundingSphere();
    const group = new THREE.Group();
    group.name = name;
    group.add(new THREE.Mesh(g, material));
    return group;
  }
  const ring = ([x, y, z], rx, rz, n) => Array.from({ length: n }, (_, i) =>
    [x + rx * cos(tau * i / n), y, z + rz * sin(tau * i / n)]);
  function join(low, high, bottom, top = bottom) {
    for (let i = 0; i < low.length; i++) {
      const j = (i + 1) % low.length;
      quad(low[j], low[i], high[i], high[j], bottom, top);
    }
  }

  function makePalm() {
    // The trunk first bows, then straightens as the crown approaches the sun.
    const trunk = y => [1.18 * sin(y * .175), y, .21 * sin(y * .51)];
    const base = trunk(9.38);
    let last = ring(trunk(-.18), .49, .49, 8);
    for (let i = 1; i <= 21; i++) {
      const y = i * .45;
      const r = .242 - .007 * y + .144 * Math.exp(-y * 1.38) + max(0, y - 8.3) ** 2 * .11;
      const rim = ring(trunk(y - .068), r, r, 8);
      const lip = ring(trunk(y), r + .023, r + .023, 8);
      join(last, rim, tint(0x744937, between(.54, .85)), tint(0xb2855b, between(.63, 1.12)));
      join(rim, lip, tint(0x543530), tint(0x997045));
      last = lip;
    }
    // A frond's midrib follows an arc in a vertical plane. A gentle sideways
    // curl and a different fall for each pinna break up the comb-like outline.
    for (let f = 0; f < 22; f++) {
      const az = 2.39996 * f + between(-.14, .14);
      const layer = f / 21;
      const length = 2.45 + 2.63 * sin(.165 + layer * 2.65) + between(-.28, .28);
      const lift = 1.43 - 1.57 * layer ** 1.44 + between(-.084, .084);
      const bend = .85 + 1.03 * sin(layer * 2.51) + between(-.18, .18);
      const curl = between(-.56, .56);
      const mid = (t, side = 0, fall = 0) => offset(base, az,
        length * (sin(lift) - sin(lift - bend * t)) / bend,
        length * (cos(lift - bend * t) - cos(lift)) / bend - fall, side + curl * t * t);
      const dry = f > 18;
      const leaf = dry ? choose([0x938443, 0x886032, 0x536132]) :
        f < 7 ? choose([0x789335, 0x60a442, 0x8ca539]) :
        choose([0x297653, 0x3f793b, 0x32623c, 0x266047, 0x4e842f]);
      for (let i = 0; i < 8; i++) {
        const t = i / 8, u = t + .125;
        const a = .083 * (1.08 - t), b = .083 * (1.08 - u);
        quad(mid(t, -a), mid(t, a), mid(u, b), mid(u, -b),
          tint(i < 2 ? 0x9b753c : 0x82973a), tint(dry ? 0x97713a : 0x98a249));
      }
      const count = Math.round(length * 5.1);
      for (const side of [-1, 1]) {
        for (let i = 0; i < count; i++) {
          if (random() < (dry ? .15 : .034)) continue;
          const dt = .81 / count, t = .128 + (i + random() * .43) * dt;
          const l = length * between(.103, .157) * pow(sin(PI * (t - .03)), .62);
          const sweep = (.046 + t * .083) * between(.86, 1.24);
          const drop = l * between(.54, 1.04) * (.48 + .94 * layer);
          const tip = mid(t + sweep, side * l, drop);
          const elbow = mid(t + sweep * .51 + dt * .61, side * l * .56, drop * .28);
          const shade = between(.66, 1.31);
          const root = tint(leaf, shade * .49), edge = tint(leaf, shade);
          const start = mid(t), end = mid(t + dt * between(.88, 1.15));
          tri(start, end, elbow, root, root, edge);
          tri(start, elbow, tip, root, edge, tint(leaf, shade * 1.25));
          if (i % 3 === 2) {
            tri(start, mid(t + sweep * .46 - dt * .17, side * l * .54, drop * .27), tip, root, edge, edge);
          }
        }
      }
    }
    for (let i = 0; i < 10; i++) {
      const p = offset(base, i * 2.4, .355, between(-.49, -.05));
      const belt = ring(p, .15, .15, 5);
      for (let j = 0; j < 5; j++) {
        tri(belt[j], belt[(j + 1) % 5], offset(p, 0, 0, -.195), tint(0x79612a), tint(0x8d6430), tint(0x382a20));
        tri(belt[j], belt[(j + 1) % 5], offset(p, 0, 0, .255), tint(0x938439), tint(0x75622e), tint(0x474325));
      }
    }
  }

  function rosette(p, size, count, desert) {
    const tones = desert ? [0x638551, 0x7f993c, 0x889637, 0x4a722f] :
      [0x287745, 0x518635, 0x33734c, 0x1e6144, 0x729d34];
    for (let i = 0; i < count; i++) {
      const a = i * 2.4 + between(-.15, .15);
      const tone = choose(tones), f = i / count;
      const d = size * (.19 + f * .88) * between(.8, 1.09);
      const h = size * (1.26 - f * .79) * between(.76, 1.02);
      const w = size * between(.077, .174);
      const l = offset(p, a, d * .48, h * .74, -w);
      const r = offset(p, a, d * .48, h * .74, w);
      const tip = offset(p, a, d, h - f ** 2 * size * .39);
      const spine = offset(p, a, d * .44, h * .84);
      const dark = tint(tone, .19), mid = tint(tone, .68), sun = tint(tone, 1.37);
      tri(p, l, spine, dark, mid, sun);
      tri(p, spine, r, dark, sun, mid);
      tri(l, spine, tip, mid, sun, sun);
      tri(spine, r, tip, sun, mid, mid);
    }
  }
  function makeBush() {
    for (let i = 0; i < 9; i++) {
      const p = [i % 2 ? -.28 : .31, -.055, -1.41 + i * .35];
      const size = [0, 8].includes(i) ? .72 : between(.84, 1.25);
      rosette(p, size, 13, false);
      if (i % 3 !== 1) continue;
      for (let k = 0; k < 3; k++) {
        const a = k * 2.4 + i;
        const flower = offset(p, a, between(.21, .53), between(.98, 1.26));
        quad(p, offset(p, a, .012, 0, .024), offset(flower, a, 0, 0, .02), flower, tint(0x2e5e31), tint(0x8ea63d));
        for (let j = 0; j < 6; j++) {
          const az = j * 2.4 + a;
          const start = offset(flower, a, 0, .019 * j);
          const tip = offset(start, az, .154, .071 + .018 * j);
          const knee = offset(start, az, .089, .071, .065);
          tri(start, knee, tip, tint(0xc41436), tint(0xff3421, 1.22), tint(0xffb53d, 1.29));
          tri(start, offset(start, az, .089, .07, -.059), tip, tint(0xc41436), tint(0xf93838), tint(0xff9c25));
        }
      }
    }
    for (const s of [-1, 1]) {
      for (let i = 0; i < 5; i++) rosette([.59 * s, -.042, -1.33 + i * .65], between(.34, .58), 5, false);
    }
  }

  function makeCliff() {
    function sage(p, scale) {
      for (let i = 0; i < 4; i++) {
        const size = scale * between(.43, 1.04);
        const centre = offset(p, i * 2.4, scale * (i ? .64 : 0), size * .25);
        const edge = ring(centre, size, size, 5);
        const tone = choose([0x5e723e, 0x89913b, 0x637a33, 0x376742]);
        const base = offset(p, 0, 0, -scale * .6);
        const top = offset(centre, .5, size * .2, size * .59);
        for (let j = 0; j < 5; j++) {
          const a = edge[j], b = edge[(j + 1) % 5];
          tri(a, b, top, tint(tone, .87), tint(tone), tint(tone, 1.46));
          tri(a, b, base, tint(tone, .74), tint(tone, .75), tint(0x393926));
        }
      }
    }
    // Headlands share horizontal strata. Persistent angular channels make the
    // rock read as a fractured mass even when seen from a car at road level.
    const beds = [0xa15243, 0xd37b4c, 0xdb905a, 0xb15f4c, 0xd97c4c, 0xed9c58, 0xd3784f, 0xffbc70];
    function crag(x, z, rx, rz, h, n, layers) {
      const joints = Array.from({ length: n }, (_, j) => {
        const a = (j + between(-.24, .24)) * tau / n;
        const scale = between(.76, 1.06);
        return [rx * cos(a) * scale, rz * sin(a) * scale, between(.84, 1.08), between(.66, 1.15)];
      });
      let prev;
      for (let i = 0; i <= layers; i++) {
        const t = i / layers;
        const r = 1 - .32 * t ** .54 - .23 * t ** 5 + (i % 2) * .066;
        const loop = joints.map(([dx, dz, rise]) => {
          const k = r * between(.93, 1.11);
          return [Math.max(-23.95, Math.min(23.95, x + dx * k - t * rx * .25)),
            -4 + (h + 4) * t * rise + between(-.31, .31),
            Math.max(-29.99, Math.min(29.99, z + dz * k))];
        });
        if (prev) {
          for (let j = 0; j < n; j++) {
            const s = (j + 1) % n;
            const tone = beds[(i - 1) % beds.length], gain = joints[j][3] * between(.84, 1.11);
            quad(prev[s], prev[j], loop[j], loop[s], tint(tone, .65 * gain), tint(tone, gain));
          }
        }
        prev = loop;
      }
      const top = [x - .25 * rx, h + .12, z];
      for (let j = 0; j < n; j++) {
        tri(prev[j], top, prev[(j + 1) % n], tint(choose([0xc6854e, 0xd59457, 0x818638, 0x9b863a])));
      }
      if (h > 4) {
        sage(top, between(.8, 1.83));
        for (let j = 0; j < n; j += 4) {
          if (random() < .5) rosette(prev[j], between(.61, 1.37), 9, true);
          else sage(prev[j], between(.43, 1.2));
        }
      }
    }
    crag(-6, 1, 19, 24, 32, 17, 8);
    crag(-8, -19, 16, 12, 24, 12, 6);
    crag(-6, 19, 17, 12, 19, 14, 7);
    for (let i = 0; i < 6; i++) crag(between(4, 10), i * 9 - 22, 12, 9, between(13, 25), 11, 7);
    for (let i = 0; i < 12; i++) crag(between(13, 17.8), -25 + 4.5 * i, 6, 5, between(3, 10), 9, 4);
    for (let i = 0; i < 19; i++) {
      const z = -27 + i * 3;
      crag(between(18, 21.4), z, 2.5, 2.6, between(.45, 2.8), 7, 2);
      rosette([22.6, -.07, z], between(.78, 1.29), 8, true);
    }
  }

  function makeBridge() {
    const red = tint(0xcd3522), oxide = tint(0x9d261d), dark = tint(0x681f21);
    const lit = tint(0xf45427), rim = tint(0xff8351), gold = tint(0xffb453, 2);
    const stone = tint(0x65515a), foot = tint(0x413d50);
    function box(x, y, z, w, h, d, colour, cap = colour) {
      const row = yy => [[x - w / 2, yy, z - d / 2], [x + w / 2, yy, z - d / 2],
        [x + w / 2, yy, z + d / 2], [x - w / 2, yy, z + d / 2]];
      const a = row(y - h / 2), b = row(y + h / 2);
      join(a, b, colour);
      quad(...a, colour);
      quad(...b.reverse(), cap);
    }
    box(0, -1.26, 0, 21.8, 2.35, 240, dark, oxide);
    for (const z of [-64, 64]) {
      box(0, -23.3, z, 30, 3.4, 10.4, foot, stone);
      box(0, -20.96, z, 29, 1.28, 9, stone);
      box(0, -6, z, 25, 3.6, 4, oxide, red);
      for (const s of [-1, 1]) {
        const x = s * 11;
        box(x, -16, z, 5.8, 9, 7.3, stone);
        box(x, -11, z, 6.2, 1, 7.7, foot);
        box(x, -5.45, z, 4.8, 10.1, 5.5, oxide);
        box(x, .03, z, 4, .98, 5.6, red, lit);
        box(x, 23.2, z, 2.67, 47.1, 3.3, red);
        for (const side of [-1, 1]) {
          // Recessed vertical panels with stepped, sunlit edges.
          box(x, 23.5, z + 1.66 * side, 1.36, 46.3, .08, oxide);
          box(x + 1.35 * side, 22.2, z, .07, 44, 1.32, dark);
          for (const k of [-1, 1]) {
            box(x + k * 1.04, 22.8, z + 1.74 * side, .58, 45.8, .45, lit, rim);
            box(x + k * 1.32, 22.4, z + 1.95 * side, .073, 44.5, .095, rim);
          }
        }
        for (const y of [1, 16, 28, 38, 45.5]) box(x, y, z, 3.05, .53, 4.28, red, rim);
        box(x, 46.94, z, 2.36, .95, 3.04, lit);
        box(x, 47.52, z, 1.68, .45, 2.42, red);
        box(x, 47.99, z, .44, .52, .44, gold);
      }
      for (const y of [16, 28, 38, 45.5]) {
        box(0, y, z, 20, 1.92, 2.51, red, lit);
        for (const side of [-1, 1]) {
          box(0, y, z + side * 1.31, 20, 1.24, .126, oxide);
          box(0, y + .93, z + side * 1.38, 20, .14, .27, rim);
          box(0, y - .93, z + side * 1.38, 20, .14, .27, lit);
          for (let j = -9; j <= 9; j += 1.5) box(j, y, z + side * 1.43, .13, 1.67, .18, lit);
          for (const k of [-1, 1]) {
            const dz = z + side * 1.23;
            tri([k * 9.7, y - .87, dz], [k * 6, y - .87, dz], [k * 9.7, y - 4.4, dz], red, lit, oxide);
            if (side > 0) quad([k * 6, y - .89, z - 1.23], [k * 6, y - .89, z + 1.23],
              [k * 9.7, y - 4.4, z + 1.23], [k * 9.7, y - 4.4, z - 1.23], dark);
          }
        }
      }
    }
    const cableY = z => Math.abs(z) < 64 ? 15 + 31 * (z / 64) ** 2 : 2.5 + 43.5 * ((120 - Math.abs(z)) / 56) ** 1.35;
    for (const side of [-1, 1]) {
      const x = side * 11;
      box(x, -.51, 0, 1, 1.02, 240, red, lit);
      box(x, -2.44, 0, .88, .62, 240, oxide);
      box(x, .94, 0, .15, .12, 240, lit, rim);
      box(x, .42, 0, .11, .12, 240, red);
      for (let z = -120; z <= 120; z += 4) {
        const y = cableY(z);
        if (Math.abs(z) === 120) {
          // Embed the cable end inside a stepped anchorage at the abutment.
          const end = Math.sign(z);
          box(x, 1.66, end * 118.5, 1.74, 3.32, 3, oxide, lit);
          box(x, 2.49, end * 117.1, 1.45, 2.91, 1.9, red, rim);
        } else if (Math.abs(z) !== 64) {
          box(x, y / 2, z, .115, y, .115, oxide);
          box(x, .52, z, .26, 1.12, .31, red);
          box(x, y, z, .64, .67, .3, red);
          box(x - side * .17, 1.11, z, .22, .15, .26, gold);
        }
        if (z === 120) break;
        // A rising or falling deck truss behind the red outer flange.
        const y0 = z % 8 ? -2.3 : -.7, y1 = -3 - y0;
        const edge = x + .18 * side;
        quad([edge, y0, z], [edge, y0 - .23, z], [edge, y1 - .23, z + 4], [edge, y1, z + 4], lit);
      }
      let last;
      for (let z = -120; z <= 120; z += 2) {
        const current = Array.from({ length: 8 }, (_, j) =>
          [x + .283 * sin(j * PI / 4), cableY(z) + .34 * cos(j * PI / 4), z]);
        if (last) join(last, current, red);
        last = current;
      }
    }
  }

  // Sandstone spires are eroded at the joints between strata. Every ring
  // reuses the same faults so the rock reads as a single tilted formation.
  function spire(x,z,h,radius,depth,n){
    const faults=Array.from({length:n},(_,i)=>{
      const a=tau*(i+between(-.14,.14))/n, k=between(.78,1.09);
      return [k*cos(a),k*sin(a),between(.65,1.1)];
    });
    const bands=[[0,1.42,0xb04e2e],[.12,1.21,0xad4224],[.22,1,0xd95f32],[.26,1.07,0xff9252],
      [.285,1.05,0xfdb367],[.31,.9,0xa7482d],[.49,.82,0xe4793f],[.60,.73,0xe78543],
      [.625,.69,0xffb267],[.67,.64,0xba4e31],[.69,.79,0xe98345],[.735,.82,0xffbc6e],
      [.85,.74,0xc2542e],[.92,.68,0xcf6237],[.952,.72,0xf28746],[1,.68,0xfbbd66]];
    let last;
    for(const [t,r,col] of bands){
      const loop=faults.map(([dx,dz])=>{
        const f=r*between(.95,1.04);
        return [x+radius*(dx*f-.13*t),h*t-2.2*(1-t)+h*(.057*dx+.046*dz),z+depth*dz*f];
      });
      if(last)for(let i=0;i<n;i++){
        const j=(i+1)%n, gain=faults[i][2];
        quad(last[j],last[i],loop[i],loop[j],tint(col,.68*gain),tint(col,gain));
      }
      last=loop;
    }
    for(let j=0;j<n;j++)tri(last[j],[x,h,z],last[(j+1)%n],tint(0xffb459));
  }
  function makeArch(){
    for(const s of [-1,1]){
      spire(s*21,0,20,6.8,10,15);
      spire(s*18,5,12,5.7,6,11);
    }
    // The arch spans the track at least 9 m above the player.
    let last;
    for(let i=-15;i<=15;i++){
      const t=i/15, x=t*21;
      const floor=14-5*t*t+between(-.36,.36);
      const top=19.4+between(-.45,.45)+sin(t*6)*.66;
      const face=5.3+between(-.66,.66);
      const row=[[x,floor,-3],[x,floor,face-2],[x,floor+.91,face],[x,top-1.8,face-.46],
        [x,top-.9,face+.32],[x,top,face-.26],[x,top,-4],[x,floor,-3]];
      if(last)for(let k=0;k<row.length-1;k++){
        const col=[0x62271d,0x91361b,0xcc532e,0xea763e,0xf19149,0xffcd6d,0xbc6031][k];
        quad(last[k],row[k],row[k+1],last[k+1],tint(col,.76),tint(col,1.08));
      }
      last=row;
    }
  }
  function makeCactus(){
    function arm(x,h,y=0) {
      let last=ring([0,y-.28,0],.217,.23,10);
      for(const [t,w,size] of [[.13,.65,.23],[.24,.92,.214],[.37,1,.21],[.85,1,.196],[.966,1,.158],[1,1,.023]]){
        const loop=ring([x*w,y+t*h,0],size,size,10);
        join(last,loop,tint(0x2d5945),tint(0x679249));
        last=loop;
      }
    }
    arm(0,4.45);arm(.76,1.86,1.28);arm(-.92,1.98,.77);
    rosette([.34,-.074,.23],.78,9,true);
    rosette([-.58,-.06,-.18],.49,8,true);
  }
  if(map==='desert')return {
    spire:model('Red stacks',()=>{
      spire(0,0,37,8,11,16);
      spire(-5,-10,24,5,6,11);
      spire(6,10,12,4,5,10);
    }),
    needle:model('Sandstone hoodoo',()=>spire(0,0,19,3.15,4,10)),
    cactus:model('Saguaro',makeCactus),
    arch:model('Sandstone arch',makeArch)
  };
  if(map==='rain'){
    const cliff=model('Blue granite',makeCliff);
    const colors=cliff.children[0].geometry.attributes.color;
    for(let i=0;i<colors.count;i++){
      const k=colors.getX(i);
      colors.setXYZ(i,.054*k,.10*k,.18*k);
    }
    return {cliff,bush:model('Roadside leaves',makeBush)};
  }
  return {
    palm: model('Coconut palm', makePalm),
    bush: model('Heliconias', makeBush),
    cliff: model('Sandstone headland', makeCliff),
    bridge: model('Suspension bridge', makeBridge)
  };
}
