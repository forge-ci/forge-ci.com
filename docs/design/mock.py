import sys
W,H=1600,1060
o=[]
def a(s):o.append(s)
def t(x,y,s,c="#f0efec",sz=13,w=400,anc="start",f="Inter, DejaVu Sans, sans-serif"):
    s=s.replace("&","&amp;").replace("<","&lt;").replace(">","&gt;")
    a(f'<text x="{x}" y="{y}" fill="{c}" font-size="{sz}" font-weight="{w}" text-anchor="{anc}" font-family="{f}">{s}</text>')
def m(x,y,s,c="#c3c2b7",sz=12,w=400,anc="start"):t(x,y,s,c,sz,w,anc,"DejaVu Sans Mono, monospace")
def r(x,y,w,h,fill,rx=6,stroke=None):
    a(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{rx}" fill="{fill}"'+(f' stroke="{stroke}"' if stroke else '')+'/>')
BG="#0d0d0d";S1="#1a1a19";S2="#222220";B="#2c2c2a";TX="#f0efec";T2="#c3c2b7";MU="#898781"
BLUE="#3987e5";GRN="#3ebc95";OR="#d95926";YEL="#fab219";RED="#e5484d";OK="#0ca30c"
a(f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">')
r(0,0,W,H,BG,0)
# header
t(32,40,"forge-ci",TX,20,700); t(122,40,"/ GitOps",MU,20,400)
tabs=["Jobs","Hosts","Policy","Drain","Audit"];x=300
for i,tb in enumerate(tabs):
    t(x,40,tb,TX if i==0 else MU,15,600 if i==0 else 400)
    if i==0: r(x-4,50,48,3,BLUE,1)
    if i==0: r(x+38,27,26,18,"#3987e533",9); m(x+51,40,"24",BLUE,11,700,"middle")
    x+=110 if i==0 else 90
a(f'<circle cx="1370" cy="35" r="5" fill="{OK}"/>'); t(1382,40,"Live · updated 2s ago · SSE",T2,13)
r(1540,22,28,24,S2,6); m(1554,39,"?",MU,13,700,"middle")
a(f'<line x1="0" y1="64" x2="{W}" y2="64" stroke="{B}"/>')
# KPI strip
k=[("Running","17","16 Dell · 1 hosted",GRN),("Queued","7","oldest 4m12s",YEL),("Slots busy","17 / 48","2 hosts online",BLUE),
   ("Queue wait p50 / p95","18s / 3m40s","last 1h",T2),("Over typical","2","runtime > 2x p50",OR),("Failed · 1h","3","of 41 finished",RED)]
cx=32
for lab,v,sub,c in k:
    r(cx,80,244,78,S1,8,B); t(cx+16,104,lab,MU,12); t(cx+16,134,v,c,24,700); t(cx+16,150,sub,MU,11); cx+=256
# filter bar
r(32,174,1536,44,S1,8,B)
chips=[("org: all ▾",None),("repo: all ▾",None),("host: all ▾",None),("status: active ▾",None),("ref: any ▾",None),("group by: host ▾",BLUE)]
cx=44
for c,hl in chips:
    w=len(c)*7.4+22; r(cx,183,w,26,"#3987e522" if hl else S2,13,hl or B); t(cx+11,201,c,hl or T2,12); cx+=w+8
r(cx+10,183,360,26,BG,6,B); m(cx+22,201,"/  filter: repo:soldr job:lint actor:zackees",MU,12)
t(1556,201,"j/k move · enter expand · l logs · o open run",MU,11,anc="end")
# queued section
y=238
t(32,y+14,"QUEUED",YEL,12,700); t(96,y+14,"7 jobs waiting for a slot · sorted by wait, longest first",MU,12)
y+=26; r(32,y,1536,128,S1,8,B)
hdr=[(48,"ORG / REPO"),(300,"WORKFLOW › JOB"),(640,"REF"),(800,"ACTOR"),(920,"WANTS"),(1100,"WAITING"),(1362,"BLOCKED BY"),(1500,"LINK")]
for hx,hh in hdr: t(hx,y+20,hh,MU,10,700)
q=[("FastLED/FastLED","ci › build-esp32s3","PR #2187","zackees","linux-x64-large",252,"no_free_slot · jw22 full",YEL),
   ("obs-rust/obs-rust","lint › soldr lint","main","bot:renovate","forge-quick",95,"runner_starting",BLUE),
   ("forge-ci/soldr","test › ci-test (shard 3)","merge_group","zackees","linux-x64-large",41,"no_free_slot",YEL)]
yy=y+44
for repo,job,ref,act,want,wait,why,c in q:
    a(f'<circle cx="40" cy="{yy-4}" r="4" fill="none" stroke="{c}" stroke-width="2"/>')
    t(48,yy,repo,TX,13,600); t(300,yy,job,T2,13); m(640,yy,ref,BLUE if "PR" in ref else T2); t(800,yy,act,T2,12); m(920,yy,want,MU)
    r(1100,yy-10,200,8,S2,4); r(1100,yy-10,min(200,wait*200/300),8,YEL if wait>120 else "#fab21988",4)
    m(1306,yy,f"{wait//60}m{wait%60:02d}s",YEL if wait>120 else T2,12,600)
    t(1362,yy,why,MU,12); t(1500,yy,"run ↗",BLUE,12)
    yy+=26
t(48,yy,"+ 4 more queued  ▸",MU,12)
# running
y=y+146
t(32,y+14,"RUNNING",GRN,12,700); t(108,y+14,"grouped by host · runtime bar = elapsed vs this job's p50 (tick) over the last 30 runs",MU,12)
y+=26
cols=[(48,"ORG / REPO"),(250,"WORKFLOW › JOB"),(560,"REF · COMMIT"),(760,"ACTOR"),(870,"SLOT"),(950,"WAITED"),(1030,"RUNTIME vs p50"),(1330,"STEP"),(1500,"LINKS")]
def host(y,name,busy,mx,queued,rows,extra=None):
    h=40+len(rows)*30+(24 if extra else 0)
    r(32,y,1536,h,S1,8,B)
    a(f'<circle cx="48" cy="{y+20}" r="5" fill="{OK}"/>'); t(60,y+25,name,TX,14,700)
    t(190,y+25,"nixos · forge-pool · lane forge-ci",MU,12)
    r(470,y+14,220,10,S2,5); r(470,y+14,220*busy/mx,10,BLUE,5); m(700,y+24,f"{busy}/{mx} slots · {queued} queued here",T2,12)
    t(1556,y+25,"cordon · drain ▸ (Drain tab)",MU,11,anc="end")
    yy=y+40
    for hx,hh in cols: t(hx,yy+4,hh,MU,10,700)
    yy+=24
    for (repo,job,ref,sha,act,slot,waited,rt,p50,step,st) in rows:
        c={"run":GRN,"start":BLUE,"over":OR}[st]
        a(f'<circle cx="40" cy="{yy-4}" r="4" fill="{c}"/>')
        t(48,yy,repo,TX,13,600); t(250,yy,job,T2,13); m(560,yy,ref,BLUE if ref.startswith("PR") else T2); m(660,yy,sha,MU)
        t(760,yy,act,T2,12); m(870,yy,slot,MU); m(950,yy,waited,MU)
        bw=200; scale=bw/(2.5*p50); w=min(bw,rt*scale)
        r(1030,yy-10,bw,8,S2,4); r(1030,yy-10,w,8,c,4)
        a(f'<line x1="{1030+p50*scale}" y1="{yy-14}" x2="{1030+p50*scale}" y2="{yy+2}" stroke="{TX}" stroke-width="1.5"/>')
        m(1236,yy,f"{rt//60}m{rt%60:02d}s",OR if st=="over" else T2,12,600); m(1290,yy,"start" if st=="start" else "",BLUE,10)
        t(1330,yy,step,MU,12); t(1500,yy,"run ↗  logs",BLUE,12)
        yy+=30
    if extra: t(48,yy-4,extra,MU,12)
    return y+h+12
y=host(y,"dell-jw22zc3",10,24,7,[
 ("forge-ci/soldr","ci › soldr lint","main","a1f9c02","zackees","s07","4s",19,22,"3/5 clippy","run"),
 ("FastLED/FastLED","ci › build-uno","PR #2185","9c3e1d4","zackees","s03","11s",412,180,"6/9 compile","over"),
 ("obs-rust/obs-rust","test › nextest linux","PR #640","77ab0e2","dependabot","s11","2m03s",305,290,"4/6 nextest","run"),
 ("forge-ci/gh-runner","deploy › dry-activate","main","3be8811","zackees","s14","0s",6,95,"1/7 set up job","start"),
],"+ 6 more on this host  ▸")
y=host(y,"dell-fsx3mn2",6,24,0,[
 ("forge-ci/zccache","ci › ci-test","merge_group","e01c7aa","zackees","s02","9s",140,160,"5/8 test","run"),
 ("talos-hq/talos","build › image","main","5d2f0b9","talos-bot","s05","1m12s",920,410,"7/9 push","over"),
],"+ 4 more  ▸   ·   heartbeat 64s ago (stale > 30s shown amber)")
# hosted group collapsed
r(32,y,1536,36,S1,8,B); a(f'<circle cx="48" cy="{y+18}" r="5" fill="{MU}"/>'); t(60,y+23,"GitHub-hosted",TX,14,700)
t(190,y+23,"1 running · obs-rust/obs-rust › macos › build-arm64 · 6m10s  ▸",MU,12); y+=48
# recent finished strip
r(32,y,1536,36,S1,8,B); t(48,y+23,"RECENTLY FINISHED (15 min)",MU,11,700)
fx=250
for i,c in enumerate([OK]*9+[RED]+[OK]*6+[RED,OK,OK,MU]+[OK]*4+[RED,OK]):
    r(fx+i*14,y+12,10,12,c,2)
t(640,y+23,"hover = repo/job/duration · click = jump to run · failures pinned for 1h",MU,12); y+=48
# legend
lg=[(GRN,"running"),(BLUE,"starting (slot assigned, runner booting)"),(OR,"over 2x typical"),(YEL,"queued > 2 min"),(RED,"failed")]
lx=32
for c,l in lg:
    a(f'<circle cx="{lx+5}" cy="{y+4}" r="5" fill="{c}"/>'); t(lx+16,y+9,l,MU,12); lx+=len(l)*7+50
a(f'<line x1="{lx+10}" y1="{y-6}" x2="{lx+10}" y2="{y+12}" stroke="{TX}" stroke-width="1.5"/>'); t(lx+18,y+9,"= p50 of last 30 runs of this job",MU,12)
t(1568,y+9,"Design mockup · forge-ci.com#38 Jobs tab · not built",MU,11,anc="end")
a('</svg>')
open(sys.argv[1],"w").write("\n".join(o))
