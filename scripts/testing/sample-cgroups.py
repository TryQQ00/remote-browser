"""Sample aggregate numbers only. Run on a Linux cgroup v2 host with Docker."""
import json, sys, time, subprocess
from datetime import datetime, timezone
from pathlib import Path

prefix, duration = sys.argv[1], int(sys.argv[2])
assert prefix in ('rb-media-test', 'remote-browser', 'rb-v2-viewer', 'rb-astra', 'rb-astra-viewer')
def totals():
    numbers = list(map(int, Path('/proc/stat').read_text().splitlines()[0].split()[1:9]))
    return sum(numbers), numbers[3]+numbers[4], numbers[7]

def counters(file):
    return {k:int(v) for k,v in (line.split() for line in file.read_text().splitlines())}

def paths():
    suffix = '$' if prefix.endswith('-viewer') else '-'
    ids = subprocess.check_output(['docker','ps','--no-trunc','--filter','name=^/'+prefix+suffix,
        '--format','{{.Names}} {{.ID}}'],text=True)
    return {('viewer' if name.endswith('-viewer') else name[len(prefix)+1:].removesuffix('-1')):
            Path('/sys/fs/cgroup/system.slice/docker-'+cid+'.scope')
        for name,cid in (line.split() for line in ids.splitlines())}

end = time.monotonic() + duration
last = {}
first = True
before = totals()
while time.monotonic() < end:
    if first or not groups or time.monotonic() >= refresh or any(not p.exists() for p in groups.values()):
        groups = paths()
        first = False
        refresh = time.monotonic()+15
    record={'at':datetime.now(timezone.utc).isoformat(),'groups':{}}
    now=time.monotonic()
    t=totals()
    dt=max(1,t[0]-before[0])
    record.update(cpu=round(100*(1-(t[1]-before[1])/dt),2),steal=round(100*(t[2]-before[2])/dt,2))
    before=t
    for name,p in groups.items():
        try:
            stats=counters(p/'cpu.stat')
            rss=counters(p/'memory.stat')['anon']
            oom=counters(p/'memory.events')['oom_kill']
            cur=(now,stats['usage_usec'],stats.get('nr_periods',0),stats.get('nr_throttled',0))
            prev=last.get(p)
            last[p]=cur
            if prev:
                cpu=round((cur[1]-prev[1])/1e6/(now-prev[0]),3)
                total=cur[2]-prev[2]
                encoders=zombies=0
                for pid in (p/'cgroup.procs').read_text().splitlines():
                    try:
                        process=Path('/proc',pid,'stat').read_text().rsplit(')',1)
                        encoders+=process[0].endswith('(rb-media')
                        zombies+=process[1].startswith(' Z ')
                    except (OSError,IndexError): pass
                record['groups'][name]=dict(cpu=cpu,periods=total,throttled=cur[3]-prev[3],
                    rssMiB=round(rss/1048576,1),oom=oom,encoders=encoders,zombies=zombies)
        except (OSError,KeyError): pass
    if record['groups']: print(json.dumps(record,separators=(',',':')),flush=True)
    time.sleep(2)
