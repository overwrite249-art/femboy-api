/** GLSL for the 3D closet. Two materials (cushion and clay) and a soft shadow. */

const LIGHT = `
uniform vec3 uLight;
uniform float uEyeZ;
uniform vec2 uEye;
vec3 toLinear(vec3 c){return c*c*(c*.305306011+.682171111)+c*.012522878;}
vec3 toScreen(vec3 c){return max(1.055*pow(max(c,0.),vec3(.416666667))-.055,0.);}
/* The room as a shiny thing sees it: one big window, a strip light, pink walls. */
float studio(vec3 r){
	vec2 w=r.xy/(1.25+r.z)-vec2(-.33,.4);
	w=vec2(w.x*.96+w.y*.28,w.y*.96-w.x*.28);
	vec2 e=smoothstep(vec2(.235,.17),vec2(.19,.13),abs(w));
	float pane=e.x*e.y*(1.-.75*smoothstep(.018,.006,abs(w.x)));
	float strip=smoothstep(.62,.72,r.x)*smoothstep(.98,.86,r.x)*smoothstep(-.55,.1,r.y)*.35;
	return pane+strip;
}
vec3 lit(vec3 base,vec3 n,vec3 v,float gloss,float sheen,float open){
	float d=dot(n,uLight);
	float wrap=clamp((d+.42)/1.42,0.,1.);
	wrap*=wrap;
	float up=n.y*.5+.5;
	vec3 sky=mix(vec3(1.,.6,.7)*.3,vec3(1.,.985,.98)*.62,up);
	/* Light that went through the cloth comes back a little warmer. */
	vec3 through=base*vec3(1.,.42,.4)*(1.-wrap)*.16*open;
	vec3 color=base*(sky*open+vec3(1.,.965,.91)*wrap*1.06*mix(.7,1.,open))+through;
	float facing=clamp(dot(n,v),0.,1.);
	float edge=pow(1.-facing,3.2);
	color+=mix(base,vec3(1.,.86,.88),.55)*edge*sheen*(.35+.65*up);
	if(gloss>0.){
		vec3 h=normalize(uLight+v);
		float s=pow(max(dot(n,h),0.),mix(14.,90.,gloss));
		vec3 r=reflect(-v,n);
		color+=(s*.35+studio(r)*(.5+.5*edge))*gloss*vec3(1.,.985,.98)+edge*gloss*.22*vec3(1.,.8,.85);
	}
	return color;
}`

/* ----------------------------------------------------------------- cushion */

export const CUSHION_VERTEX = `#version 300 es
precision highp float;
layout(location=0) in vec3 aCell;
uniform mat4 uModel,uView;
uniform vec2 uSize,uPivot;
uniform float uSide,uPuff,uAir;
uniform vec3 uBend;
out vec2 vUv;
out vec3 vWorld;
out float vTwist;
out float vLean;
void main(){
	float air=max(uAir,0.);
	vec3 p=vec3((aCell.x-uPivot.x)*uSize.x,(uPivot.y-aCell.y)*uSize.y,aCell.z*uSide*uSize.x*uPuff*air);
	float t=clamp(-p.y/uSize.y,0.,1.);
	/* Without air the shoulders narrow and the hem drops. */
	float slack=clamp(1.-air,0.,1.);
	p.x*=1.-slack*.07*(.4+t);
	p.y*=1.+slack*.03*t;
	p.x+=uBend.x*t*t;
	p.z+=uBend.y*t*t;
	float a=uBend.z*t;
	float c=cos(a),s=sin(a);
	p.xz=vec2(c*p.x+s*p.z,-s*p.x+c*p.z);
	vTwist=a;
	vLean=2.*uBend.y*t/uSize.y;
	vec4 world=uModel*vec4(p,1.);
	vWorld=world.xyz;
	vUv=aCell.xy;
	gl_Position=uView*world;
}`

export const CUSHION_FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
in vec3 vWorld;
in float vTwist;
in float vLean;
uniform sampler2D uArt,uField;
uniform mat4 uModel;
uniform vec2 uSize;
uniform float uSide,uPuff,uAir,uLit,uGrey,uGloss,uSheen,uGlow,uFade;
uniform vec4 uKnit;
uniform vec3 uTint;
out vec4 oColor;
${LIGHT}
float hash(vec2 p){return fract(sin(dot(p,vec2(41.3,289.1)))*43758.5453);}
float noise(vec2 p){
	vec2 i=floor(p),f=fract(p);
	f=f*f*(3.-2.*f);
	return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),f.x),f.y);
}
/* One column of stocking stitch: two leaning strands per cell. */
float stitch(vec2 p){
	vec2 c=vec2(fract(p.x)-.5,p.y);
	float lean=abs(c.x);
	float y=fract(c.y+lean*1.15)-.5;
	return smoothstep(.62,.05,length(vec2((lean-.25)*3.1,y*1.55)));
}
void main(){
	vec4 art=texture(uArt,vUv);
	float alpha=clamp((art.a-.42)/max(fwidth(art.a),.04)+.5,0.,1.)*uFade;
	if(alpha<.02)discard;
	vec3 base=toLinear(art.rgb/max(art.a,.02))*uTint;
	vec4 form=texture(uField,vUv);
	float air=clamp(uAir,0.,1.6);
	vec3 n=vec3(form.xy*uPuff*air,max(form.z,.02));
	float slack=clamp(1.-air,0.,1.);
	if(slack>.01){
		vec2 q=vUv*vec2(7.,5.);
		vec2 e=vec2(.05,0.);
		float f=noise(q+noise(q*.7)*2.);
		n.xy+=vec2(f-noise(q+e+noise((q+e)*.7)*2.),noise(q+e.yx+noise((q+e.yx)*.7)*2.)-f)*slack*9.;
	}
	if(uKnit.x>0.){
		vec2 k=vUv*uSize/uKnit.x;
		k.y*=1.28;
		float fine=clamp(1.6-fwidth(k.x)*3.2,0.,1.)*smoothstep(uKnit.y,uKnit.y+.05,vUv.y);
		if(fine>0.){
			float h=stitch(k);
			vec2 g=vec2(stitch(k+vec2(.08,0.))-h,h-stitch(k+vec2(0.,.08)));
			n.xy-=g*fine*uKnit.z*max(.25,air);
			base*=mix(1.,.86+.2*h,fine*uKnit.w);
		}
	}
	n=normalize(n);
	n.z*=uSide;
	n.yz=normalize(vec2(n.y+n.z*vLean,n.z-n.y*vLean))*length(n.yz);
	float c=cos(vTwist),s=sin(vTwist);
	n.xz=vec2(c*n.x+s*n.z,-s*n.x+c*n.z);
	n=normalize(mat3(uModel)*n);
	vec3 v=normalize(vec3(uEye,uEyeZ)-vWorld);
	float grey=dot(base,vec3(.3,.59,.11));
	base=mix(base,vec3(grey)*vec3(.93,.92,1.)*.82+.05,uGrey);
	float open=mix(1.,.62+.38*smoothstep(0.,.035,form.a),air);
	vec3 color=lit(base,n,v,uGloss,uSheen,open);
	color+=uGlow*vec3(1.,.28,.42)*pow(1.-clamp(dot(n,v),0.,1.),2.)*.9;
	color=mix(base,color,uLit);
	oColor=vec4(toScreen(color),1.)*alpha;
}`

export const CUSHION_SHADOW = `#version 300 es
precision mediump float;
in vec2 vUv;
uniform sampler2D uArt;
uniform float uFade,uLit;
out vec4 oColor;
void main(){
	float a=smoothstep(.3,.7,texture(uArt,vUv).a)*uFade*uLit;
	oColor=vec4(a);
}`

/* -------------------------------------------------------------------- clay */

export const CLAY_VERTEX = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPosition;
layout(location=1) in vec3 aNormal;
layout(location=2) in float aOpen;
uniform mat4 uModel,uView;
uniform float uInk,uUnit;
uniform vec4 uWag;
out vec3 vLocal;
out vec3 vLocalNormal;
out vec3 vNormal;
out vec3 vWorld;
out float vOpen;
void main(){
	vec3 p=aPosition;
	vLocal=p;
	vLocalNormal=aNormal;
	p+=aNormal*uInk/uUnit;
	/* A tail: further from the root moves more, and a little later. */
	if(uWag.w>0.){
		float t=clamp(length(p.xy)/uWag.w,0.,1.4);
		p.x+=sin(uWag.x-t*2.2)*uWag.y*t*t;
		p.z+=cos(uWag.x*.7-t*1.7)*uWag.z*t*t;
	}
	vec4 world=uModel*vec4(p,1.);
	vWorld=world.xyz;
	vNormal=mat3(uModel)*aNormal;
	vOpen=aOpen;
	gl_Position=uView*world;
}`

/**
 * uPart: 0 plain, 1 body, 2 head, 3 tail, 4 body lying down. The coat and the whole face are
 * drawn here from the position on the model, so they stay sharp at any size.
 */
export const CLAY_FRAGMENT = `#version 300 es
precision highp float;
in vec3 vLocal;
in vec3 vLocalNormal;
in vec3 vNormal;
in vec3 vWorld;
in float vOpen;
uniform vec3 uFur,uBelly,uMark,uEar,uInkColor;
uniform float uInk,uGloss,uSheen,uFade,uAlpha;
uniform int uPart;
uniform vec4 uFace;
uniform vec4 uCoat;
out vec4 oColor;
${LIGHT}
float cover(float d){return clamp(.5-d/max(fwidth(d),1e-5),0.,1.);}
float oval(vec2 p,vec2 c,vec2 r){return (length((p-c)/r)-1.)*min(r.x,r.y);}
float line(vec2 p,vec2 a,vec2 b,float r){
	vec2 q=p-a,d=b-a;
	return length(q-d*clamp(dot(q,d)/dot(d,d),0.,1.))-r;
}
float arc(vec2 p,vec2 c,float r,float t){
	vec2 q=p-c;
	float d=abs(length(q)-r)-t;
	return max(d,q.y);
}
void main(){
	if(uInk>0.){oColor=vec4(toScreen(uInkColor),1.)*uFade;return;}
	vec3 p=vLocal,ln=normalize(vLocalNormal);
	vec3 base=uFur;
	float gloss=uGloss;
	if(uPart==1){
		float front=smoothstep(.05,.35,ln.z);
		base=mix(base,uBelly,cover(oval(p.xy,vec2(0.,.4),vec2(.115,.17)))*front);
		base=mix(base,uBelly,smoothstep(.075,.06,p.y+.05*sin(p.x*60.))*step(.02,uCoat.z));
		if(uCoat.x>.5){
			float ring=abs(fract(p.y*7.5+.1)-.5);
			base=mix(base,uMark,smoothstep(.17,.13,ring)*smoothstep(.09,.13,abs(p.x))*smoothstep(.15,.2,p.y)*(1.-front*.65));
		}
		if(uCoat.y>.5)base=mix(base,uMark,cover(oval(p.xy,vec2(.17,.3),vec2(.13,.12))));
	}else if(uPart==2){
		vec2 q=p.xy;
		float front=smoothstep(.02,.22,ln.z);
		if(uCoat.x>.5){
			float m=min(line(q,vec2(0.,.235),vec2(0.,.15),.014),min(line(q,vec2(-.066,.225),vec2(-.052,.16),.012),line(q,vec2(.066,.225),vec2(.052,.16),.012)));
			base=mix(base,uMark,cover(m)*smoothstep(-.3,.1,ln.z));
			float side=min(line(vec2(abs(q.x),q.y),vec2(.31,.0),vec2(.25,.0),.011),line(vec2(abs(q.x),q.y),vec2(.3,-.05),vec2(.25,-.045),.01));
			base=mix(base,uMark,cover(side));
		}
		if(uCoat.y>.5){
			base=mix(base,uFace.w>0.?uMark:uMark,cover(oval(q,vec2(-.2,.17),vec2(.15,.17))));
		}
		if(uCoat.z>.5)base=mix(base,uBelly,cover(min(oval(q,vec2(0.,-.115),vec2(.15,.1)),line(q,vec2(0.,-.05),vec2(0.,.06),.022+max(0.,-q.y)*.2)))*front);
		/* inner ears */
		vec2 ear=vec2(abs(q.x)-.205,q.y-.265);
		ear=vec2(ear.x*.93-ear.y*.36,ear.y*.93+ear.x*.36);
		float inner=max(abs(ear.x)*1.75+ear.y*.8-.055,-ear.y-.075);
		base=mix(base,uEar,cover(inner)*smoothstep(.1,.35,ln.z));
		/* cheeks */
		base=mix(base,uEar*vec3(1.,.72,.76),(1.-smoothstep(.02,.062,length((vec2(abs(q.x),q.y)-vec2(.215,-.078))*vec2(.8,1.15))))*.7*front);
		/* eyes: uFace = look x, look y, lids open, happy */
		vec2 look=uFace.xy*vec2(.016,.013);
		vec2 e=vec2(abs(q.x-look.x),q.y-look.y);
		float open=max(uFace.z,.0);
		float eye=oval(e,vec2(.135,.012),vec2(.036,.05*max(open,.09)));
		float smile=arc(vec2(e.x,-e.y),vec2(.135,.01),.034,.0085);
		smile=arc(vec2(e.x,(q.y-look.y)),vec2(.135,-.004),.036,.0085);
		smile=max(abs(length(e-vec2(.135,-.006))-.036)-.0085,-(e.y+.006));
		float lids=mix(cover(eye),cover(smile),step(.5,uFace.w))*front;
		base=mix(base,uInkColor,lids);
		float s=min(length(vec2(abs(q.x-look.x)-.135,0.)+vec2(0.))+1.,1.);
		vec2 g=q-look;
		float sx=g.x>0.?g.x-.135:g.x+.135;
		float shine=min(length(vec2(sx-.012,g.y-.033))-.0135,length(vec2(sx+.012,g.y+.006))-.0062);
		float lit0=cover(shine)*step(.5,open)*step(uFace.w,.5)*front;
		base=mix(base,vec3(1.),lit0);
		gloss=max(gloss,lids*.55);
		/* nose and mouth */
		float nose=max(abs(q.x)*.9+(-(q.y+.052))*.75-.0,.0);
		nose=max(abs(q.x)*1.05-(q.y+.078)*.95,q.y+.05);
		base=mix(base,vec3(.86,.12,.22),cover(nose)*front);
		float m1=max(abs(length(vec2(abs(q.x)-.026,q.y+.086))-.026)-.006,q.y+.086);
		base=mix(base,uInkColor,cover(m1)*front);
		/* whiskers */
		vec2 w=vec2(abs(q.x),q.y);
		float wh=min(line(w,vec2(.225,-.105),vec2(.3,-.09),.0035),line(w,vec2(.222,-.13),vec2(.292,-.135),.0035));
		base=mix(base,uInkColor,cover(wh)*.5*front);
	}else if(uPart==4){
		if(uCoat.x>.5){
			float ring=abs(fract(p.x*5.6+.2)-.5);
			base=mix(base,uMark,smoothstep(.17,.13,ring)*smoothstep(.17,.24,p.y)*step(p.x,.12));
		}
		if(uCoat.y>.5)base=mix(base,uMark,cover(oval(p.xy,vec2(-.2,.33),vec2(.17,.13))));
		if(uCoat.z>.5)base=mix(base,uBelly,smoothstep(.2,.215,p.x+.015*sin(p.y*70.))*smoothstep(.115,.1,p.y));
	}else if(uPart==3){
		float t=length(p.xy);
		if(uCoat.x>.5)base=mix(base,uMark,smoothstep(.2,.15,abs(fract(t*8.)-.5)));
		base=mix(base,uCoat.z>.5?uBelly:uMark,smoothstep(uCoat.w-.09,uCoat.w-.08,t));
	}
	vec3 v=normalize(vec3(uEye,uEyeZ)-vWorld);
	vec3 color=lit(base,normalize(vNormal),v,gloss,uSheen,vOpen);
	oColor=vec4(toScreen(color),1.)*uFade*uAlpha;
}`

export const CLAY_SHADOW = `#version 300 es
precision mediump float;
uniform float uFade;
out vec4 oColor;
void main(){oColor=vec4(uFade);}`

/* ------------------------------------------------------------------ shadow */

export const SCREEN_VERTEX = `#version 300 es
precision highp float;
layout(location=0) in vec2 aCorner;
uniform vec2 uCrop;
out vec2 vUv;
void main(){
	vUv=(aCorner*.5+.5)*uCrop;
	gl_Position=vec4(aCorner,0.,1.);
}`

export const BLUR_FRAGMENT = `#version 300 es
precision mediump float;
in vec2 vUv;
uniform sampler2D uSource;
uniform vec2 uStep;
out vec4 oColor;
void main(){
	vec4 c=texture(uSource,vUv)*.227027;
	c+=(texture(uSource,vUv+uStep*1.384615)+texture(uSource,vUv-uStep*1.384615))*.316216;
	c+=(texture(uSource,vUv+uStep*3.230769)+texture(uSource,vUv-uStep*3.230769))*.070270;
	oColor=c;
}`

export const WALL_FRAGMENT = `#version 300 es
precision mediump float;
in vec2 vUv;
uniform sampler2D uSource;
uniform vec4 uShade;
out vec4 oColor;
void main(){
	float a=texture(uSource,vUv).a*uShade.a;
	oColor=vec4(uShade.rgb*a,a);
}`
