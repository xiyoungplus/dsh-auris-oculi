"""临时诊断：端到端修复后锚点对比。跑完即删。"""
import json

old = json.load(open(r'C:\Users\XiYoung\AppData\Local\Temp\batch-verify\BV1t5kYzcEmC\anchors.json', encoding='utf-8'))
new = json.load(open(r'C:\Users\XiYoung\AppData\Local\Temp\longseg-after\anchors.json', encoding='utf-8'))

def stats(a):
    d = [u['t_end'] - u['t_start'] for u in a]
    d.sort()
    return 'n=%d  longest=%.2fs  median=%.2fs' % (len(a), d[-1], d[len(d) // 2])

print('BEFORE', stats(old))
print('AFTER ', stats(new))
print()
print('%-5s %-34s %-34s' % ('id', 'BEFORE', 'AFTER'))
for o, n in zip(old, new):
    od, nd = o['t_end'] - o['t_start'], n['t_end'] - n['t_start']
    mark = '  <<<' if abs(od - nd) > 1.0 else ''
    if od > 15 or nd > 15 or mark:
        print('%-5s %7.2f-%7.2f(%6.2fs) %-10r %7.2f-%7.2f(%6.2fs)%s'
              % (o['unit_id'], o['t_start'], o['t_end'], od, o['text_span'][:10],
                 n['t_start'], n['t_end'], nd, mark))
print()
sb = sorted((u['t_end'] - u['t_start'] for u in old))
sa = sorted((u['t_end'] - u['t_start'] for u in new))
print('BEFORE >15s anchors:', sum(1 for x in sb if x > 15))
print('AFTER  >15s anchors:', sum(1 for x in sa if x > 15))
