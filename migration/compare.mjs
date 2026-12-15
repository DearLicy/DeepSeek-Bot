import assert from "node:assert/strict";
import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";

const expected = ["pair","first-run","home","sidebar","sidebar-folded","bot-edit","model-menu","computer","plugins","settings","channel","long-chat","approval"];
const groups = ["1280x778","1440x900","390x844"].flatMap(size=>["daylight","midnight"].map(skin=>size+"-"+skin));
const file = (side, name) => "evidence/screens-"+side+"/"+name;
const commit = (side) => readFileSync(file(side,"commit.txt"),"utf8").trim();
assert.equal(commit("upstream"),"1826b45f8b677e16e48347989fbcc805e6cbddf8");
assert.equal(commit("candidate"),process.env.GITHUB_SHA);
const report = side => JSON.parse(readFileSync(file(side,"report.json"),"utf8"));
const upstream=report("upstream"), candidate=report("candidate");
assert.equal(candidate.browser,upstream.browser);
assert.equal(candidate.fixed,upstream.fixed);
for (const run of [upstream,candidate]) assert.deepEqual(run.failures,[]);

const rows = [];
let html = `<!doctype html><meta charset="utf-8"><title>DeepSeek Bot · 逐屏对照</title>
<style>body{background:#15171a;color:#eee;font:16px system-ui;margin:24px}section{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px}img{width:100%;height:auto}a{color:#92c5ff}h2{font-weight:500;font-size:18px;margin:36px 0 10px}</style>
<h1>OpenMausBot v0.1.206 · DeepSeek Bot</h1><p>每行从左到右依次为上游、二开版和像素差异。点击放大查看。动态时间、头像和登录码区域已做遮盖。百分比只用于定位差异，仍需人工核对。</p>`;
for(const id of groups) {
  const [w,h]=id.split("-")[0].split("x").map(Number);
  mkdirSync("evidence/diff/"+id,{recursive:true});
  for(const name of expected) {
    const path=id+"/"+name;
    const [before,after]=["upstream","candidate"].map(side=>{
      const png=PNG.sync.read(readFileSync(file(side,path+".png")));
      assert.equal(png.width,w,path);
      assert.equal(png.height,h,path);
      assert.ok(readFileSync(file(side,path+".html"),"utf8").includes("<button"),path);
      return png;
    });
    const delta=new PNG({width:w,height:h});
    const pixels=pixelmatch(before.data,after.data,delta.data,w,h,{threshold:0.1});
    const ratio=Number((pixels*100/(w*h)).toFixed(4));
    writeFileSync("evidence/diff/"+path+".png",PNG.sync.write(delta));
    rows.push({id,name,pixels,ratio});
    html+="<h2>"+path+" · "+ratio+"%</h2><section>";
    for(const kind of ["screens-upstream","screens-candidate","diff"]) {
      const src=kind+"/"+path+".png";
      html+='<a href="'+src+'"><img loading="lazy" src="'+src+'" alt="'+kind+'"></a>';
    }
    html+="</section>";
  }
}
writeFileSync("evidence/index.html",html);
writeFileSync("evidence/diff.json",JSON.stringify(rows,null,2)+"\n");
appendFileSync(process.env.GITHUB_STEP_SUMMARY,[
  "## 同一套夹具的原生界面对照", "",
  "上游 `"+commit("upstream")+"` · 二开 `"+commit("candidate")+"`",
  "", "| 场景 | "+groups.join(" | ")+" |", "|---|"+"---:|".repeat(groups.length),
  ...expected.map(name=>"| "+name+" | "+groups.map(id=>rows.find(r=>r.id===id&&r.name===name).ratio+"%").join(" | ")+" |"),
  "", "请下载 visual-review 并打开 index.html。百分比为变化像素比例，需人工核查。","",
].join("\n"));
