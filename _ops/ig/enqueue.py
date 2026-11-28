#!/usr/bin/env python3
"""把做好的貼文加進 ig/queue.json，讓 GAS（ShareGo_IG_Publisher）到時間自動發。
用法：python3 _ops/ig/enqueue.py <slug> [--at 2026-12-01T20:00:00+08:00] [--no-story]
預設 --at = 現在（台北時間），GAS 每 10 分鐘檢查一次。清單只保留最近 14 天。"""
import json,os,sys,datetime as dt
ROOT=os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
TZ=dt.timezone(dt.timedelta(hours=8))
a=sys.argv[1:]; slug=a[0]
at=a[a.index('--at')+1] if '--at' in a else dt.datetime.now(TZ).replace(microsecond=0).isoformat()
p=json.load(open(os.path.join(ROOT,'_ops/ig/posts',slug+'.json')))
d=os.path.join(ROOT,'ig',slug); n=len([f for f in os.listdir(d) if f[:2].isdigit() and f.endswith('.jpg')])
base=f'https://crm.momowinwin.com/ig/{slug}/'
item={'slug':slug,'type':'carousel' if n>1 else 'image','images':[f'{base}{i+1:02d}.jpg' for i in range(n)],
      'caption':p['caption'],'story_url':None if '--no-story' in a or not os.path.exists(os.path.join(d,'story.jpg')) else base+'story.jpg','publish_at':at}
assert len(item['caption'])<=2200
qp=os.path.join(ROOT,'ig/queue.json')
q=json.load(open(qp)) if os.path.exists(qp) else []
cut=dt.datetime.now(TZ)-dt.timedelta(days=14)
q=[x for x in q if x['slug']!=slug and dt.datetime.fromisoformat(x['publish_at'])>cut]+[item]
q.sort(key=lambda x:x['publish_at'])
json.dump(q,open(qp,'w'),ensure_ascii=False,indent=1)
print(json.dumps({'queued':slug,'type':item['type'],'images':n,'story':bool(item['story_url']),'publish_at':at},ensure_ascii=False))
