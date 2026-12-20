import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { ReadingExperimentProps } from "./types";

const readings = [
  {
    title: "铜哨换过手吗？", focus: 3, quote: "铜哨在右腕上晃出一道暗光。",
    evidence: [[1, "挂左腕。右手留着拿灯。"], [2, "林岚低头摸住左腕，铜哨还在。"]],
    alone: "右腕上的反光把读者的视线从老陈的手带回林岚，单读本段看不出错处。",
    together: "老陈指定挂左腕，第二章林岚还亲手确认过。第三章忽然换到右腕，读者可能以为铜哨也有异变。",
    alternative: "换腕可能是有意的伏笔，但目前两段之间没有换手动作。",
    suggestion: "如无换腕情节，可只将“右腕”改为“左腕”。若刻意留疑，让林岚也察觉红绳换了边，不必当场解释。",
  },
  {
    title: "两次找鞋，删掉一句？", focus: 2, quote: "“我鞋丢了。”",
    evidence: [[2, "巡官，是我。我鞋丢了，你帮我找找。"], [2, "“他闺女叫什么？”她问。"], [2, "“她在榆钱巷等你。叫什么？”"]],
    alone: "单看答话，像是同一条信息说了两遍，可以考虑压缩。",
    together: "苏晚没问鞋，她问的是女儿的名字。答非所问让读者先于林岚发现异常，也给下一次追问留了理由。",
    alternative: "这既可能是模仿者只会重复，也可能是一个惊慌的人答不出话。原文还没有排除后者。",
    suggestion: "保留短答和换行，先不加“机械地重复”之类的解释。试读时留意读者在哪一句开始怀疑那个人。",
  },
  {
    title: "老陈为什么添不上煤？", focus: 3, quote: "煤铲撞了炉门两次，都没倒进去。",
    evidence: [[2, "“前年。”老陈纠正。"], [2, "苏晚抬头看他：“你记得很清楚。”"], [3, "“更三不是灯号。”"]],
    alone: "炉门的两声撞响让视线停下来，但无法仅凭这个动作判断老陈害怕什么。",
    together: "老陈记得停用铜牌的年份，却在被追问前连煤都添不好。前一场答得太快，这一场手慢了，两处合起来才显得可疑。",
    alternative: "老陈也可能只是冻僵或疲惫。将心虚写成定论会提前封住解释。",
    suggestion: "先保留撞击声。可试读一版删掉“两次”的稿子，比较少掉的停顿是否让接下来的问话来得太快。",
  },
] as const;

const axes = ["引文是否支持判断", "建议能否用于改稿", "是否误判刻意安排"] as const;

export function ReadingExperiment({ book, onOpenEvidence }: ReadingExperimentProps) {
  const [index, setIndex] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [votes, setVotes] = useState<Record<string, string>>({});
  const item = readings[index]!;
  const chapter = book.chapters.find(c => c.number === item.focus);
  const passage = chapter?.paragraphs.find(p => p.includes(item.quote));
  const variant = expanded ? "连读" : "单读";
  return (
    <section aria-label="文学审读对照实验" className="mx-auto flex max-w-6xl flex-col gap-5 p-4 md:p-8">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="story-lab-display text-2xl">同一句话，放回故事里</h2>
        <span className="text-sm text-muted-foreground">人工对照样例 · 记录只留在当前页面，不会改稿</span>
      </header>
      <div className="flex flex-wrap gap-1" role="group" aria-label="选择段落">
        {readings.map((r, n) => <Button key={r.title} variant={index === n ? "secondary" : "ghost"} aria-pressed={index === n} onClick={() => { setIndex(n); setExpanded(false); }}>{r.title}</Button>)}
      </div>
      <div className="grid items-start gap-5 md:grid-cols-2">
        <article className="story-lab-paper rounded-lg p-5 md:p-8">
          <h3 className="text-sm text-muted-foreground">第 {item.focus} 章 · {chapter?.title}</h3>
          <blockquote className="my-6 text-lg leading-loose">{passage ?? "样书已变化，无法核实引文。"}</blockquote>
          {passage && <Button variant="outline" onClick={() => onOpenEvidence({ chapterNumber: item.focus, quote: item.quote, label: item.title, status: "occurred" })}>对照原文</Button>}
          {expanded && <div className="mt-6 flex flex-col gap-2" aria-label="上下文证据">{item.evidence.map(([n, quote]) => {
            const verified = book.chapters.some(c => c.number === n && c.status === "occurred" && c.content.includes(quote));
            return <button key={quote} className="story-lab-hit rounded-md p-2 text-left hover:bg-muted focus-visible:ring-2" disabled={!verified} onClick={() => onOpenEvidence({ chapterNumber: n, quote, label: item.title, status: "occurred" })}><span className="mr-3 text-sm text-muted-foreground">第 {n} 章</span>{verified ? quote : "未找到对应证据"}</button>;
          })}</div>}
        </article>
        <article className="flex flex-col gap-4 p-2 leading-relaxed">
          <div className="flex gap-2" role="group" aria-label="阅读条件">
            <Button variant={!expanded ? "default" : "outline"} aria-pressed={!expanded} onClick={() => setExpanded(false)}>单读这一段</Button>
            <Button variant={expanded ? "default" : "outline"} aria-pressed={expanded} onClick={() => setExpanded(true)}>带上下文连读</Button>
          </div>
          <div aria-live="polite" className="flex flex-col gap-3">
            <p>{expanded ? item.together : item.alone}</p>
            {expanded && <><h4 className="font-medium text-primary">另一种解释</h4><p>{item.alternative}</p><h4 className="font-medium text-primary">可讨论的改法</h4><p>{item.suggestion}</p></>}
          </div>
          {axes.map(axis => {
            const key = `${index}:${variant}:${axis}`;
            return <fieldset key={axis}><legend className="mb-1 text-sm">{axis}</legend><div className="flex gap-1">{["是", "否", "暂不确定"].map(choice => <Button key={choice} aria-pressed={votes[key] === choice} variant={votes[key] === choice ? "secondary" : "ghost"} onClick={() => setVotes(prev => ({ ...prev, [key]: choice }))}>{choice}</Button>)}</div></fieldset>;
          })}
          <p className="text-sm text-muted-foreground">{expanded ? "单读" : "连读"}记录：{axes.map(axis => votes[`${index}:${expanded ? "单读" : "连读"}:${axis}`] ?? "未评").join(" / ")}</p>
        </article>
      </div>
    </section>
  );
}
