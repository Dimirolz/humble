#!/usr/bin/env python3
"""One measured step of the v3 table: derive parts from the v2 log, measure rebuild and the dashboard in
fresh processes, check all results against the v2 baseline. Usage:
  scripts/stepbench.py STEP [-- ENV=V ...]   writes results/steps/STEP-<size>.json"""
import json, os, shutil, subprocess, sys
ROOT=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RUNS='/tmp/runs'
BASE=RUNS+'/base'
HS=ROOT+'/bin/hstore'
step=sys.argv[1]
env=dict(os.environ); sizes=[('1m',30),('10m',15)]
for a in sys.argv[2:]:
    if a=='--': continue
    if a.startswith('sizes='): sizes=[x for x in sizes if x[0] in a[6:].split(',')]; continue
    k,v=a.split('=',1); env[k]=v
def timed(args, out):
    t=out+'.time'
    subprocess.run(['/usr/bin/time','-v','-o',t,HS]+args,check=True,env=env,stdout=subprocess.DEVNULL)
    txt=open(t).read()
    kb=[int(l.split()[-1]) for l in txt.splitlines() if 'Maximum resident' in l][0]
    el=[l.split()[-1] for l in txt.splitlines() if 'Elapsed' in l][0]
    return kb/1024, el
for tag,runs in sizes:
    D=f'{RUNS}/data/step-{tag}'; R=f'{RUNS}/steps/{step}/{tag}'
    shutil.rmtree(D,ignore_errors=True); os.makedirs(D); os.makedirs(R,exist_ok=True)
    shutil.copytree(f'{RUNS}/data/{tag}/log.pristine',D+'/log')
    subprocess.run([HS,'compact',D],check=True,env=env,stdout=subprocess.DEVNULL)
    if env.get('SKIP_VERIFY')!='1':
        v=subprocess.run([HS,'verify',D],capture_output=True,text=True,env=env)
        assert v.returncode==0, v.stderr
    reb_rss,reb_el=timed(['bench-rebuild','-out',R+'/rebuild.json',D],R+'/rebuild')
    reb=json.load(open(R+'/rebuild.json'))
    disk=int(subprocess.check_output(['du','-sb',D+'/parts']).split()[0])
    log=int(subprocess.check_output(['du','-sb',D+'/log']).split()[0])
    subprocess.run(['sh','-c',f'find {D}/parts -type f -print0 | xargs -0 -I{{}} dd of={{}} oflag=nocache conv=notrunc,fdatasync count=0 status=none'],check=False)
    q_rss,q_el=timed(['bench-queries','-runs',str(runs),'-out',R+'/queries.json',D],R+'/queries')
    q=json.load(open(R+'/queries.json'))
    base=json.load(open(f'{BASE}/{tag}/queries.json'))
    diffs=[k for k in base['results'] if json.dumps(base['results'][k],sort_keys=True)!=json.dumps(q['results'].get(k),sort_keys=True)]
    t=q['timings']; bt=base['timings']
    ratio={k:round(t[k][0]/max(bt[k][0],1e-3),2) for k in t}
    worst=sorted(ratio.items(),key=lambda x:-x[1])[:5]
    summary=dict(step=step,size=tag,warm_rss=q['rss_warm_mib'],peak_rss=q_rss,anon=q.get('rss_anon_mib'),file=q.get('rss_file_mib'),go_heap=q['go_heap_mib'],go_total=q.get('go_total_mib'),gc_cpu=q.get('gc_cpu_share'),
      rebuild_peak=reb_rss,rebuild_s=reb['rebuild_s'],parts_mib=disk/2**20,log_mib=log/2**20,cold_all_ms=q['cold_all_ms'],
      sum30=sum(v[0] for k,v in t.items() if k.endswith('/30d')),base_sum30=sum(v[0] for k,v in bt.items() if k.endswith('/30d')),
      result_diffs=diffs,n_results=len(base['results']),worst_ratio=worst,timings=t)
    os.makedirs(ROOT+'/results/steps',exist_ok=True)
    json.dump(summary,open(f'{ROOT}/results/steps/{step}-{tag}.json','w'),indent=0)
    print(tag,{k:(round(v,1) if isinstance(v,float) else v) for k,v in summary.items() if k not in('timings',)},flush=True)
