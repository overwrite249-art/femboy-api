# The 3D layer

The drawings on the site turn into soft objects with light, shadow and weight.
There is no 3D library and there are no model files: about 9 KB of compressed
WebGL code builds everything in the browser from the same pictures the flat
site uses.

## The rule that keeps it safe

The page is complete without it. Every scene has its flat artwork in the HTML,
and only when the first 3D frame is ready does that artwork fade out. If
anything goes wrong at any point, the scene removes itself and the drawing is
back.

No 3D code is downloaded or run when:

- effects are on *Light*, or *Automatic* judged the device too slow
  (see "Light effects" in [CONSOLE.md](../CONSOLE.md));
- the browser has no WebGL 2, or only a software renderer (choosing *All of
  them* skips the second check).

While it runs, it watches the real frame rate. It first draws fewer pixels and,
if that is not enough, hands the page back to the flat artwork. *Reduced motion*
gives the same objects standing still, drawn once.

## How the pieces work

| File | What it does |
| --- | --- |
| `app/depth/inflate.ts` | Blows up a flat picture. The outline is held shut (Poisson equation, edge at zero), ink lines pull the surface in, and the result is a mesh plus a field of surface directions. A few milliseconds per picture. |
| `app/depth/clay.ts` | Models smooth solids as distance functions and meshes them. The cats and round parts are made of this. |
| `app/depth/shaders.ts` | Two materials (cushion and clay), knitting, faces and coats, one soft shadow. |
| `app/depth/stage.ts` | One WebGL context for the whole page. Each picture is an ordinary canvas in the page flow; it is drawn only while it is on screen and something in it moves. |
| `app/depth/hero.ts`, `rack.ts`, `steps.ts`, `closing.ts` | The four landing scenes. |
| `app/depth/soft.ts`, `pet.ts` | Any illustration, and any small cat. |
| `app/components/depth.tsx` | The React side: when to start, when to stop. |
| `app/components/tilt.tsx`, `app/depth.css` | Cards that lean, keys that press, fields that are cut in. Plain CSS, mixed from the theme colours. |

One unit in a scene is one CSS pixel on the page plane, and positions are read
from the HTML. To move something, move it in CSS.

## Adding a picture

```tsx
<SoftImage src="/images/yarn.webp" width={517} height={560} puff={0.75} />
```

`puff` is thickness (0 to 1), `crease` how hard ink lines pull in, `gloss` how
shiny it is, `turn` how far it follows the pointer, and `hangs` makes it swing
from its top edge. Pictures need a transparent background and clear outlines.

## What it means

Air stands for health. A channel that is up is full of air; taking it down lets
the air out and greys it. Keep that meaning if you add more: do not deflate
something that is fine.

The berry bead stands for one request. On the rail it rolls to the elected
channel; in the four steps it visits the key, the piggy bank, the signpost and
the receipt in turn, and each does its job when the bead lands. That journey
runs once when the section is first seen and again on a click. Between journeys
nothing is drawn.
