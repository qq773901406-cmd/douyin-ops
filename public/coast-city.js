// Static scenery for the coast race. Dimensions are in metres. Buildings are
// drawn facing local +Z and turned inside the group so clones can follow the road.
export function createCityKit(THREE, map='coast') {
  const rain=map==='rain', desert=map==='desert';
  const stone = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .72 });
  const glass = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: .21, metalness: .52, envMapIntensity: .76
  });
  const light = new THREE.MeshBasicMaterial({ vertexColors: true });
  const steel = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: .34, metalness: .56, envMapIntensity: .6
  });
  const cotton = rain?0x43446e:0xfff1d8, shell = rain?0x594373:0xf6ccaf, concrete = rain?0x41485f:0xb8aaa1, navy = 0x132338;
  const teal = 0x166675, copper = 0xc98853, gold = rain?0xff479a:0xffc576, mint = rain?0x19faff:0x74ffed;
  const coral = rain?0xf81967:0xff554c, pink = 0xff5584, white = 0xfff5df, ink = 0x13192c;
  const batches = new Map(), palette = new Map();

  // One indexed mesh per surface type. No textures, DOM, or per-window objects.
  function face(mat, hex, points) {
    if (!batches.has(mat)) batches.set(mat, { xyz: [], rgb: [], index: [] });
    const { xyz, rgb, index } = batches.get(mat);
    const start = xyz.length / 3;
    if (!palette.has(hex)) palette.set(hex, new THREE.Color(hex).toArray());
    const color = palette.get(hex);
    for (const p of points) {
      xyz.push(...p);
      rgb.push(...color);
    }
    for (let i = 2; i < points.length; i++) index.push(start, start+i-1, start+i);
  }
  function assemble(name, build, street = false) {
    build();
    const group = new THREE.Group();
    group.name = name;
    for (const [material, { xyz, rgb, index }] of batches) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(xyz, 3));
      geo.setAttribute('color', new THREE.Float32BufferAttribute(rgb, 3));
      geo.setIndex(index);
      geo.computeVertexNormals();
      if (street) geo.rotateY(Math.PI / 2);
      geo.computeBoundingSphere();
      const mesh = new THREE.Mesh(geo, material);
      mesh.receiveShadow = material !== light;
      group.add(mesh);
    }
    batches.clear();
    return group;
  }
  // Convex loops start at the near left and run clockwise in the XZ plane.
  function outline(w, d, r = 0, steps = 1, x = 0, z = 0) {
    if (!r) return [[x-w/2,z+d/2],[x+w/2,z+d/2],[x+w/2,z-d/2],[x-w/2,z-d/2]];
    const ring = [];
    for (let corner = 0; corner < 4; corner++) {
      const cx = x + (corner < 2 ? 1 : -1) * (w / 2 - r);
      const cz = z + (corner === 0 || corner === 3 ? 1 : -1) * (d / 2 - r);
      for (let j = 0; j <= steps; j++) {
        const a = (1-corner-j/steps) * Math.PI / 2;
        ring.push([cx + r*Math.cos(a), cz + r*Math.sin(a)]);
      }
    }
    return ring;
  }
  function loft(mat, color, y, h, ring, top = ring, caps = true) {
    const a = ring.map(([x,z]) => [x,y,z]);
    const b = top.map(([x,z]) => [x,y+h,z]);
    for (let i = 0; i < a.length; i++) {
      const j = (i+1) % a.length;
      face(mat, color, [a[i],a[j],b[j],b[i]]);
    }
    if (caps) {
      face(mat, color, b);
      face(mat, color, a.reverse());
    }
  }
  function box(mat, color, x,y,z, w,h,d) {
    loft(mat,color,y-h/2,h,outline(w,d,0,1,x,z));
  }
  function front(mat, color, x,y,z,w,h,slant = 0) {
    face(mat,color,[[x-w/2,y-h/2,z],[x+w/2,y-h/2,z],
      [x+w/2+slant,y+h/2,z],[x-w/2+slant,y+h/2,z]]);
  }
  function rod(mat,color,a,b,r,n = 6) {
    const axis = new THREE.Vector3().subVectors(b,a).normalize();
    const first = Math.abs(axis.y) < .9 ? new THREE.Vector3(0,1,0) : new THREE.Vector3(1,0,0);
    const u = first.cross(axis).normalize(), v = axis.clone().cross(u);
    const radial = [];
    for (let i = 0; i < n; i++) {
      const angle = i*2*Math.PI/n;
      radial.push(u.clone().multiplyScalar(r*Math.cos(angle)).addScaledVector(v,r*Math.sin(angle)));
    }
    const start = radial.map(p => p.clone().add(a).toArray()), end = radial.map(p => p.clone().add(b).toArray());
    for (let i = 0; i < n; i++) {
      const j = (i+1) % n;
      face(mat,color,[start[i],start[j],end[j],end[i]]);
    }
    face(mat,color,start.reverse());
    face(mat,color,end);
  }
  function beam(mat,color,a,b,r,n) {
    rod(mat,color,new THREE.Vector3(...a),new THREE.Vector3(...b),r,n);
  }

  // Small custom chamfered capitals. Each pair of digits is a pen position.
  // Flat luminous strokes stay sharp on oblique street signs without font loads.
  const letters = {
    A:'00 07 29 59 77 70 / 04 74', B:'00 09 59 78 76 54 04 / 54 73 71 60 00',
    C:'77 59 19 07 02 20 60 72', D:'00 09 59 77 72 50 00', E:'79 09 00 70 / 04 54',
    F:'79 09 00 / 04 64', H:'00 09 / 70 79 / 04 74', I:'39 30',
    L:'09 00 70', N:'00 09 / 70 79',
    O:'20 02 07 29 59 77 72 50 20', R:'00 09 59 77 76 54 04 / 44 70',
    S:'78 69 19 08 06 15 64 73 71 60 10 01', T:'09 79 / 39 30', V:'09 05 30 40 75 79'
  };
  function sign(text, color, cx,cy,z, width,height, { side = false, tilt = 0, bold = .16 } = {}) {
    const advances = [...text].map(c => c === 'I' ? .46 : c === ' ' ? .68 : 1);
    const run = advances.reduce((a,b) => a+b,0);
    const pitch = width / (run - .16);
    const project = ([u,y]) => {
      const x = u + tilt*pitch*y/height;
      return side ? [-z,cy+y,cx+x] : [cx+x,cy+y,z];
    };
    let pen = -run/2;
    for (let i = 0; i < text.length; i++) {
      const glyph = letters[text[i]];
      const middle = pen + advances[i]/2;
      pen += advances[i];
      if (!glyph) continue;
      const size = Math.min(height,pitch)*bold/2;
      if (text[i] === 'N') {
        const x = middle*pitch, w = pitch*.3325, h = height/2 + size;
        face(light,color,[[x-w-size,h],[x+w-size,-h],
          [x+w+size,-h],[x-w+size,h]].map(project));
      }
      for (const path of glyph.split(' / ')) {
        const points = path.split(' ').map(pair => {
          const ny = Number(pair[1])/9 - .5;
          const stem = text[i] === 'I' || (text[i] === 'T' && pair[0] === '3');
          const nx = stem ? 0 : Number(pair[0])/7 - .5;
          return [(middle+.665*nx)*pitch,ny*height];
        });
        // Mitred joins keep thick diagonal strokes clean at close range.
        const dirs = points.slice(1).map(([a,b],j) => {
          const [x,y] = points[j], d = Math.hypot(a-x,b-y);
          return [(a-x)/d,(b-y)/d];
        });
        const closed = points[0][0] === points.at(-1)[0] && points[0][1] === points.at(-1)[1];
        const strip = points.map(([x,y],j) => {
          const prev = dirs[j-1] ?? (closed ? dirs.at(-1) : dirs[0]);
          const next = dirs[j] ?? (closed ? dirs[0] : dirs.at(-1));
          const t = size / Math.max(.32, 1 + prev[0]*next[0] + prev[1]*next[1]);
          const dx = (prev[1]+next[1])*t, dy = -(prev[0]+next[0])*t;
          const cap = closed ? 0 : j === 0 ? -size : j === dirs.length ? size : 0;
          const u = x + prev[0]*cap, v = y + prev[1]*cap;
          return [project([u+dx,v+dy]),project([u-dx,v-dy])];
        });
        for (let j = 1; j < strip.length; j++) {
          face(light,color,[strip[j-1][0],strip[j][0],strip[j][1],strip[j-1][1]]);
        }
      }
    }
  }

  // Glazing inset between continuous dark mullions. Individual lit rooms are
  // seeded by their bay and floor, so reloading never changes the skyline.
  function curtain(ring, base, height, floors, bayWidth, hue) {
    const blues = [0x28667f,0x295470,0x345b76,0x25627a,0x476781,0x47778c,0x41637b];
    const peach = rain?[0x75bbff,0x4c83b8,0xffbf6e,0xf26ca8,0x2a91c3,0x6850bd]:[0xffad73,0xffdd9a,0xffcf84,0xff9870];
    loft(stone,navy,base,height,ring);
    ring.forEach(([x,z],edge) => {
      const [a,b] = ring[(edge+1)%ring.length];
      const len = Math.hypot(a-x,b-z);
      const bays = Math.max(1, Math.round(len/bayWidth));
      const vertex = (u,y) => [x+(a-x)*u-(b-z)*.032/len, y, z+(b-z)*u+(a-x)*.032/len];
      for (let i = 0; i < bays; i++) {
        const l = (i+.032)/bays, r = (i+.968)/bays;
        for (let j = 0; j < floors; j++) {
          const y0 = base+height*(j+.10)/floors, y1 = base+height*(j+.97)/floors;
          const seed = 17*edge + 53*i + 11*j + i*j*13;
          const lit = seed%23 < (rain?8:3);
          const color = lit ? peach[seed%peach.length] : hue || blues[(i*5 + edge*2 + Math.floor(j/3))%7];
          face(lit ? light : glass,color,[vertex(l,y0),vertex(r,y0),vertex(r,y1),vertex(l,y1)]);
        }
      }
    });
  }
  function tower() {
    // A stepped prism with continuous champagne fins and a luminous crown.
    loft(stone,concrete,0,.42,outline(22,18,2));
    curtain(outline(20.8,16.8,1.7),.42,7.38,2,2.8,teal);
    loft(steel,copper,7.8,.62,outline(22,18,2));
    loft(light,gold,8.42,.18,outline(21.9,17.9,2));
    const blocks = [[8.6,59.4,20.6,16.7,17],[68,21,17,14,6],[89,11,12.4,11,3]];
    for (const [y,h,w,d,floors] of blocks) {
      curtain(outline(w,d,2),y,h,floors,2.35);
      loft(steel,concrete,y+h-.4,.4,outline(w+.4,d+.4,2));
      loft(light,mint,y+h-.61,.21,outline(w+.25,d+.25,2));
      for (const side of [-1,1]) {
        box(steel,copper,side*(w/2-2),y+h/2,d/2,w*.019,h,.56);
        box(steel,copper,-w/2,y+h/2,side*(d/2-2),.56,h,.35);
        front(light,gold,side*(w/2-2),y+h/2,d/2+.286,.11,h-.06);
      }
    }
    for (const s of [-1,1]) {
      box(stone,concrete,s*1.12,50.1,8.45,.52,99.4,.83);
      box(stone,navy,s*1.12,83,6.82,.5,33.4,3.2);
      box(steel,copper,-10.3,34,.49*s,.5,67.4,.37);
    }
    loft(steel,navy,100,2,outline(8.6,7,1));
    loft(light,gold,102,.3,outline(8.7,7.1,1));
    box(steel,concrete,0,104,0,2.4,3.4,2.4);
    beam(steel,navy,[0,105,0],[0,112,0],.16);
    box(light,coral,0,112,0,.4,.39,.4);
  }

  function hotel() {
    // Recessed suites with continuous rounded balcony edges.
    loft(stone,concrete,0,.32,outline(28,17,2,3));
    curtain(outline(26.4,13.1,1.5,2),.32,5,1,2.3,0x337386);
    for (let i = -3; i <= 3; i++) {
      box(stone,cotton,i*3.56,2.82,7.05,.46,5,.64);
      box(steel,copper,i*3.56,.6,7.05,.65,.56,.73);
    }
    loft(stone,cotton,5.32,.48,outline(28,17,2.4,4));
    loft(light,gold,5.80,.11,outline(28,17,2.4,4));
    curtain(outline(25,13,1.6),5.91,29.7,9,2.32,0x286076);
    for (let i = 0; i < 9; i++) {
      const y = 5.91 + i*3.3;
      loft(stone,cotton,y,.42,outline(27.5,16.4,2.6,4));
      loft(glass,0x4f94a7,y+.42,.78,outline(27,16,2.6,4),undefined,false);
      loft(steel,shell,y+1.2,.09,outline(27.1,16.1,2.6,4),undefined,false);
    }
    for (const s of [-1,1]) {
      box(stone,cotton,s*8.6,20.7,7.36,.44,29.7,1.9);
      box(stone,cotton,-13.1,20.7,s*3.1,1.42,29.7,.45);
      box(stone,shell,s*3.6,20.7,7.1,.45,29.7,2.15);
    }
    loft(stone,cotton,35.61,.7,outline(28,17,2.6,4));
    loft(light,mint,36.31,.13,outline(27.8,16.8,2.6,4));
    loft(glass,teal,36.44,2.35,outline(20,11,2,3));
    loft(stone,cotton,38.79,.46,outline(21.6,12.6,2,3));
    box(stone,shell,0,38.1,6.32,15,3.3,.64);
    box(steel,navy,0,38.15,6.68,14.6,2.82,.15);
    sign('RIVIERA',gold,0,38.15,6.78,12.5,1.64,{tilt:.14});
    box(steel,navy,0,4.42,8,10,1.1,.88);
    sign('RIVIERA',white,0,4.42,8.46,7,.67,{tilt:.12});
    // Blade on the approach elevation, visible while driving parallel to the hotel.
    box(stone,shell,-13.53,18,0,.7,24,4.75);
    box(steel,navy,-13.92,18,0,.13,23.63,4.34);
    for (const s of [-1,1]) box(light,pink,-13.994,18,s*2,.01,23,.09);
    [...'HOTEL'].forEach((ch,i) => sign(ch,mint,0,26.5-4.25*i,14,2.74,3.15,{side:true}));
  }

  function shop() {
    loft(stone,concrete,0,.24,outline(24,14,.6,3));
    curtain(outline(22.5,11.7,1.25,3),.24,4.3,1,2,0x265564);
    for (const s of [-1,1]) {
      for (const x of [2.25,9.8]) box(stone,cotton,x*s,2.38,5.86,.48,4.3,.6);
      box(steel,copper,.19*s,1.7,5.98,.1,1.4,.15);
      box(stone,shell,-11.3,2.38,4.55*s,.58,4.3,.52);
    }
    // Candy-stripe sloped awnings and matching scalloped fascia.
    for (let i = 0; i < 29; i++) {
      const l = -10.15+i*.7, r = l+.7, color = i%2 ? cotton : 0xd93f4e;
      face(stone,color,[[l,3.4,7],[r,3.4,7],[r,4.32,5.9],[l,4.32,5.9]]);
      face(stone,color,[[l,3.18,7],[l+.35,3.08,7],[r,3.18,7],[r,3.4,7],[l,3.4,7]]);
    }
    loft(stone,cotton,4.54,.4,outline(24,14,2,4));
    loft(light,mint,4.94,.09,outline(23.98,13.98,2,4));
    loft(stone,0xf89b87,5.03,2.3,outline(23,12.8,2.1,4));
    for (const y of [5.62,6.12,6.62]) loft(stone,cotton,y,.16,outline(23.6,13.35,2.15,4));
    loft(stone,cotton,7.33,.36,outline(24,13.52,2.25,4));
    loft(light,coral,7.69,.12,outline(23.9,13.4,2.2,4));
    box(stone,cotton,0,6.58,6.37,16,3.04,.82);
    box(steel,0x035660,0,6.58,6.86,15.55,2.67,.18);
    sign(rain?'NEON BAR':'OCEAN BAR',rain?mint:white,0,6.58,6.98,13.97,1.57,{tilt:.14});
    for (let i = -2; i <= 2; i++) {
      const h = 2.16 - Math.abs(i)*.43;
      box(stone,shell,i*1.02,7.81+h/2,5.58,.83,h,1.31);
      front(light,pink,i*1.02,7.81+h/2,6.245,.17,h-.12);
    }
    box(stone,navy,-11.73,6.14,0,.48,2.19,9.6);
    sign('CAFE',gold,0,6.14,11.99,7.7,1.4,{side:true,tilt:.18});
    // Long, bright interior strip just above the storefront.
    front(light,gold,0,3.28,5.93,19.3,.1);
  }

  function marina() {
    // Lobed transom, flared bow, swim platform and a swept-back flybridge.
    const hull = (w,tail,nose) => {
      const half = [[.88*w,tail],[w,tail-.8],[w,1.7],[.94*w,-2.8],
        [.77*w,-5.1],[.53*w,-7],[.26*w,nose+.72]];
      return [...half,[0,nose],...half.slice().reverse().map(([x,z]) => [-x,z])];
    };
    const keel = hull(1.6,8.2,-8.05), low = hull(2.33,8.8,-8.88);
    const belt = hull(2.47,8.97,-9.18), upper = hull(2.76,9.08,-9.86);
    const rim = hull(2.83,9.18,-10);
    loft(steel,navy,-.55,.77,keel,low);
    loft(stone,cotton,.22,.53,low,belt);
    loft(glass,navy,.75,.24,belt,hull(2.53,9,-9.32));
    loft(stone,cotton,.99,.98,hull(2.53,9,-9.32),upper);
    loft(steel,copper,1.97,.13,upper,rim);
    loft(stone,0xdfae7f,2.1,.045,rim);
    loft(stone,cotton,.31,.18,outline(4.7,1.5,.22,3,0,9.25));
    for (let i = 0; i < 4; i++) box(stone,cotton,0,.63+i*.41,9.34-i*.18,2.35,.41,.48);
    const deck = (w,d,z) => outline(w,d,.62,3,0,z);
    loft(stone,cotton,2.14,.47,deck(4.72,10.7,1.08));
    loft(glass,0x183f57,2.61,1.33,deck(4.61,10.38,1.04),deck(4.31,7.88,1.39));
    loft(stone,cotton,3.94,.27,deck(4.86,10.75,2.41),deck(4.44,10.31,2.41));
    loft(stone,cotton,4.21,.33,deck(3.75,6.35,1.1));
    loft(glass,teal,4.54,.53,deck(3.78,6.37,1.1),deck(3.54,5.49,1.3));
    loft(stone,cotton,5.87,.19,deck(3.98,5.42,2));
    for (const s of [-1,1]) {
      for (const z of [-1,1.1,3.3]) beam(steel,navy,[s*2.32,2.58,z],[s*2.16,3.99,z+.6],.072);
      beam(stone,cotton,[1.61*s,5,1.45],[1.61*s,5.94,2.7],.145);
      beam(steel,navy,[1.48*s,5,0],[1.48*s,5.94,.38],.05);
      box(stone,cotton,2.25*s,1.27,9.12,.34,1.45,.46);
    }
    for (let i = 0; i < rim.length; i++) {
      const [x,z] = rim[i], [a,b] = rim[(i+1)%rim.length];
      beam(steel,cotton,[x,2.13,z],[x,2.76,z],.035,4);
      beam(steel,cotton,[x,2.76,z],[a,2.76,b],.041,4);
    }
    box(steel,navy,0,6.32,2.3,.16,.55,.2);
    beam(stone,cotton,[0,6.49,2.3],[0,6.8,2.3],.57,12);
    beam(steel,navy,[0,6.79,2.3],[0,7.28,2.3],.044);
  }

  function gantry() {
    // Box truss with a pair of back-stays. The traverse and display both
    // clear the full width of the road at y=6.
    for (const side of [-1,1]) {
      const x = side*9;
      box(stone,ink,x,.43,0,1.66,.86,2.52);
      for (const z of [-.77,.77]) {
        for (const dx of [-.54,.54]) beam(steel,concrete,[x+dx,.86,z],[x+dx,9.4,z],.13);
        for (let i = 0; i < 6; i++) {
          const dx = i%2 ? -.54 : .54, y = .87 + i*1.37;
          beam(steel,0x707e88,[x+dx,y,z],[x-dx,y+1.37,z],.084);
          if (z > 0) beam(steel,concrete,[x-.54,y,z],[x+.54,y,z],.058);
        }
      }
      for (let i = 0; i < 4; i++) {
        const z = i%2 ? .77 : -.77, y = .88+i*1.92;
        beam(steel,concrete,[x-side*.54,y,z],[x-side*.54,y+1.92,-z],.086);
      }
      box(steel,navy,x,3.98,.99,.93,6.22,.21);
      for (let i = 0; i < 8; i++) front(light,i<4 ? coral : gold,x-.15*side,1.45+i*.57,1.11,.47,.39,.3*side);
      box(light,mint,x-side*.7,3.51,.8,.089,5.03,.11);
      box(light,coral,x,9.53,0,.34,.22,.34);
    }
    for (const z of [-.77,.77]) {
      for (const y of [6.16,9.23]) beam(steel,concrete,[-9.59,y,z],[9.59,y,z],.14,8);
      for (let i = 0; i < 12; i++) {
        const x = -9+i*1.5, y = i%2 ? 6.16 : 9.23;
        beam(steel,concrete,[x,y,z],[x+1.5,15.39-y,z],.086);
        if (z > 0) beam(steel,concrete,[x,6.16,z],[x+1.5,6.16,-z],.064);
      }
    }
    box(steel,ink,0,7.76,.96,20.33,2.93,.57);
    front(light,0x121828,0,7.76,1.25,20.15,2.8);
    front(light,coral,0,9.12,1.26,20.15,.09);
    front(light,mint,0,6.4,1.26,20.15,.09);
    const name = desert?'DESERT':rain?'NEON HILLS':'COASTLINE';
    sign(name,rain?0xf73caf:0xff764b,-.05,7.66,1.27,11.92,1.59,{tilt:.23,bold:.206});
    sign(name,white,0,7.79,1.28,11.92,1.59,{tilt:.23,bold:.202});
    for (const side of [-1,1]) {
      for (let row = 0; row < 4; row++) {
        for (let col = 0; col < 5; col++) {
          if ((row+col)%2) continue;
          front(light,white,side*(7.08+col*.52+row*.103),6.98+row*.52,1.27,.52,.52,side*.103);
        }
      }
      front(light,coral,6.21*side,7.76,1.27,.15,2.08,.42*side);
      front(light,gold,6.48*side,7.76,1.27,.15,2.08,.42*side);
    }
  }

  // A rib of the lifted rail line. The playable carriageway stays 16 m wide.
  function portal() {
    for(const s of [-1,1]){
      const hue=s<0?0xff2595:0x33eeff;
      const corners=[[s*9.2,-.25],[s*9.2,4.4],[s*6.8,7.5],[0,7.5]];
      for(let i=1;i<corners.length;i++){
        const [a,b]=corners[i-1],[x,y]=corners[i];
        beam(steel,0x414360,[a,b,0],[x,y,0],.53,8);
        beam(light,hue,[a,b,.51],[x,y,.51],.103,6);
        beam(light,0xcbeaff,[a,b,.51],[x,y,.51],.055,5);
      }
      box(steel,navy,5*s,7.9,0,1.2,.8,2.2);
      box(light,hue,5*s,7.96,1.14,.94,.22,.09);
      box(light,hue,4.01*s,6.99,0,2.3,.07,.31);
    }
  }
  if(desert)return {gantry:assemble('Desert finish',gantry)};
  return {
    tower: assemble('Azure Spire',tower,true),
    hotel: assemble('Riviera',hotel,true),
    shop: assemble('Ocean Bar',shop,true),
    ...(rain ? {portal:assemble('Neon gate',portal)} : {marina:assemble('Daybreak',marina)}),
    gantry: assemble(rain?'Neon Hills':'Coastline',gantry)
  };
}
