/*
 * support-library-probe: small, self-contained x86 GetNewInf reader.
 * It is intentionally limited to metadata and never calls command entrypoints.
 * Build with scripts/build-support-library-probe.ps1; output is UTF-8 JSON.
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <setjmp.h>

typedef uint32_t u32;
static FILE *out; static jmp_buf fault; static volatile LONG guarded;
static LONG CALLBACK on_fault(EXCEPTION_POINTERS *p) { (void)p; if (guarded) { guarded=0; longjmp(fault,1); } return EXCEPTION_CONTINUE_SEARCH; }
static int readable(const void *p, SIZE_T n) { MEMORY_BASIC_INFORMATION m; if (!p || (uintptr_t)p < 0x10000) return 0; if (!VirtualQuery(p,&m,sizeof(m)) || m.State != MEM_COMMIT || (m.Protect & (PAGE_NOACCESS|PAGE_GUARD))) return 0; return (uintptr_t)p + n >= (uintptr_t)p && (uintptr_t)p + n <= (uintptr_t)m.BaseAddress + m.RegionSize; }
static void jstr(const char *s) {
  if (!s || !readable(s,1)) { fputs("null",out); return; }
  size_t n=0; while (n<65536 && readable(s+n,1) && s[n]) n++;
  int wn=MultiByteToWideChar(936,0,s,(int)n,NULL,0); if (wn<=0) { fputs("null",out); return; }
  wchar_t *w=(wchar_t*)malloc((wn+1)*sizeof(wchar_t)); if(!w){fputs("null",out);return;} MultiByteToWideChar(936,0,s,(int)n,w,wn);
  int un=WideCharToMultiByte(CP_UTF8,0,w,wn,NULL,0,NULL,NULL); char *u=(char*)malloc((un+1)); if(!u){free(w);fputs("null",out);return;} WideCharToMultiByte(CP_UTF8,0,w,wn,u,un,NULL,NULL); free(w);
  fputc('\"',out); for(int i=0;i<un;i++){ unsigned char c=(unsigned char)u[i]; if(c=='\"'||c=='\\'){fputc('\\',out);fputc(c,out);} else if(c=='\n')fputs("\\n",out); else if(c=='\r')fputs("\\r",out); else if(c=='\t')fputs("\\t",out); else if(c<0x20)fprintf(out,"\\u%04x",c); else fputc(c,out);} fputc('\"',out); free(u);
}
static void key(const char *s){fprintf(out,"\"%s\":",s);}
static void emit_arg(const u32 *a, int v2) { key("name"); jstr((const char*)a[0]); fputs(",\"description\":",out); jstr((const char*)a[1]); if (v2) { fprintf(out,",\"state\":%u,\"dataType\":%u",a[2],a[3]); } else { fprintf(out,",\"bitmapIndex\":%d,\"bitmapCount\":%d,\"dataType\":%u,\"defaultValue\":%u,\"state\":%u",(short)(a[2]&0xffff),(short)((a[2]>>16)&0xffff),a[3],a[4],a[5]); } }
static void emit_cmd(const u32 *c, int max_params) {
  key("name"); jstr((const char*)c[0]); fputs(",\"englishName\":",out); jstr((const char*)c[1]); fputs(",\"description\":",out); jstr((const char*)c[2]); fprintf(out,",\"categoryId\":%d,\"state\":%u,\"returnDataType\":%u,\"returnIsArray\":%s,\"parameterCount\":%d,\"parameters\":[",(short)(c[3]&0xffff),(unsigned)(c[3]>>16),c[4],((c[3]>>16)&(1u<<6))?"true":"false",(int)c[7]);
  int raw=(int)c[7], n=raw; if(n<0||n>256|| (n && !readable((const void*)c[8],(SIZE_T)n*24))) n=0; if(n>max_params)n=max_params; const u32 *a=(const u32*)c[8]; for(int i=0;i<n;i++){if(i)fputc(',',out);fputc('{',out);emit_arg(a+i*6,0);fputc('}',out);} fprintf(out,"],\"parametersTruncated\":%s",(raw>n)?"true":"false");
}
static void emit_event(const u32 *e, int v2, int max_params) {
  key("name"); jstr((const char*)e[0]); fputs(",\"description\":",out); jstr((const char*)e[1]); if(v2&&e[5])fprintf(out,",\"returnDataType\":%u",e[5]); fputs(",\"parameters\":[",out);
  int n=(int)e[3], stride=v2?4:3; const u32 *a=(const u32*)e[4]; if(n<0||n>64||(n&&!readable(a,(SIZE_T)n*stride*4)))n=0; if(n>max_params)n=max_params; for(int i=0;i<n;i++){if(i)fputc(',',out);fputc('{',out);emit_arg(a+i*stride,v2);fputc('}',out);} fputc(']',out);
}
static void emit_datatype(const u32 *d, int max_items) {
  key("name");jstr((const char*)d[0]);fputs(",\"englishName\":",out);jstr((const char*)d[1]);fputs(",\"description\":",out);jstr((const char*)d[2]); u32 st=d[5]; int win=(st&(1u<<6))!=0, en=(st&(1u<<22))!=0; fputs(",\"state\":",out);fprintf(out,"%u",st); fputs(",\"kind\":",out); fputs(win?"\"component\"":en?"\"enum\"":"\"type\"",out);
  fputs(",\"methods\":[",out); int mc=(int)d[3]; const int *mi=(const int*)d[4]; if(mc<0||mc>100000||(mc&&!readable(mi,(SIZE_T)mc*4)))mc=0; if(mc>max_items)mc=max_items; for(int i=0;i<mc;i++){if(i)fputc(',',out);fprintf(out,"%d",mi[i]);} fputs("],\"eventCount\":",out); int raw_ec=(int)d[7]; fprintf(out,"%d,\"events\":[",raw_ec); int ec=raw_ec; const u32 *ev=(const u32*)d[8]; int v2=ec>0&&readable(ev,12)&&((ev[2]&0x80000000u)!=0); int stride=v2?6:5; if(!win||ec<0||ec>10000||(ec&&!readable(ev,(SIZE_T)ec*stride*4)))ec=0; if(ec>max_items)ec=max_items; for(int i=0;i<ec;i++){if(i)fputc(',',out);fputc('{',out);emit_event(ev+i*stride,v2,64);fputc('}',out);} fputs("],\"eventsTruncated\":",out);fputs(raw_ec>ec?"true":"false",out); fputs(",\"propertyCount\":",out); int raw_pc=(int)d[9]; fprintf(out,"%d,\"properties\":[",raw_pc); int pc=raw_pc; const u32 *p=(const u32*)d[10]; if(pc<0||pc>100000||(pc&&!readable(p,(SIZE_T)pc*20)))pc=0; if(pc>max_items)pc=max_items; for(int i=0;i<pc;i++){if(i)fputc(',',out);const u32 *q=p+i*5;fputs("{\"name\":",out);jstr((const char*)q[0]);fputs(",\"englishName\":",out);jstr((const char*)q[1]);fputs(",\"description\":",out);jstr((const char*)q[2]);fprintf(out,",\"dataType\":%u}",q[3]&0xffff);} fputs("],\"propertiesTruncated\":",out);fputs(raw_pc>pc?"true":"false",out);
}
typedef struct { const char *name, *english, *description; short layout, type; const char *text; double number; } ProbeConstant;
static void emit_constant(const ProbeConstant *c) {
  fputs("{\"name\":",out); jstr(c->name); fputs(",\"englishName\":",out); jstr(c->english); fputs(",\"description\":",out); jstr(c->description);
  fprintf(out,",\"type\":%d,\"layout\":%d,\"value\":",c->type,c->layout);
  if(c->type==3) jstr(c->text); else if(c->type==1 || c->type==2) fprintf(out,"%.17g",c->number); else fputs("null",out);
  fputc('}',out);
}
int main(int argc,char **argv){
 if(argc<3){fprintf(stderr,"usage: support-library-probe <fne> <json> [max-items]\n");return 2;} int max_items=argc>3?atoi(argv[3]):256; if(max_items<1)max_items=1;if(max_items>4096)max_items=4096; SetErrorMode(SEM_FAILCRITICALERRORS|SEM_NOGPFAULTERRORBOX|SEM_NOOPENFILEERRORBOX); AddVectoredExceptionHandler(1,on_fault);
 char path[MAX_PATH]; strncpy(path,argv[1],MAX_PATH-1);path[MAX_PATH-1]=0; char *slash=strrchr(path,'\\'); if(slash){*slash=0;SetDllDirectoryA(path);SetCurrentDirectoryA(path);} HMODULE h=LoadLibraryExA(argv[1],NULL,LOAD_WITH_ALTERED_SEARCH_PATH); if(!h){fprintf(stderr,"LoadLibrary failed: %lu\n",GetLastError());return 3;} typedef const u32 *(WINAPI *GetNewInf)(void); GetNewInf fn=(GetNewInf)GetProcAddress(h,"GetNewInf"); if(!fn){fprintf(stderr,"GetNewInf export missing\n");return 4;} const u32 *li=NULL; guarded=1; if(setjmp(fault)==0)li=fn(); guarded=0; if(!li||!readable(li,36*4)){fprintf(stderr,"GetNewInf returned invalid metadata\n");return 5;} out=fopen(argv[2],"wb");if(!out){fprintf(stderr,"cannot open output\n");return 6;}
 fputs("{\"schemaVersion\":1,\"entrypoint\":\"GetNewInf\",\"fileName\":",out);jstr(argv[1]);fprintf(out,",\"guid\":");jstr((const char*)li[1]);fprintf(out,",\"name\":");jstr((const char*)li[9]);fprintf(out,",\"version\":{\"major\":%d,\"minor\":%d,\"build\":%d},\"required\":{\"eMajor\":%d,\"eMinor\":%d,\"krnlnMajor\":%d,\"krnlnMinor\":%d},\"state\":%u,\"description\":",(int)li[2],(int)li[3],(int)li[4],(int)li[5],(int)li[6],(int)li[7],(int)li[8],li[12]);jstr((const char*)li[11]);
 int nd=(int)li[21], nc=(int)li[25]; fprintf(out,",\"counts\":{\"dataTypes\":%d,\"commands\":%d,\"constants\":%d},\"dataTypes\":[",nd,nc,(int)li[33]); const u32 *dp=(const u32*)li[22]; if(nd<0||nd>100000||(nd&&!readable(dp,(SIZE_T)nd*56)))nd=0; if(nd>max_items)nd=max_items; for(int i=0;i<nd;i++){if(i)fputc(',',out);fputc('{',out);emit_datatype(dp+i*14,max_items);fputc('}',out);} fputs("],\"commands\":[",out); const u32 *cp=(const u32*)li[26]; if(nc<0||nc>1000000||(nc&&!readable(cp,(SIZE_T)nc*36)))nc=0; if(nc>max_items)nc=max_items; for(int i=0;i<nc;i++){if(i)fputc(',',out);fputc('{',out);emit_cmd(cp+i*9,64);fputc('}',out);} fputs("],\"constants\":[",out); int nk=(int)li[33]; const ProbeConstant *kp=(const ProbeConstant*)li[34]; if(nk<0||nk>100000||(nk&&!readable(kp,(SIZE_T)nk*sizeof(ProbeConstant))))nk=0; if(nk>max_items)nk=max_items; for(int i=0;i<nk;i++){if(i)fputc(',',out);emit_constant(kp+i);} fputs("],\"dependencies\":",out);jstr((const char*)li[35]);fputs("}\n",out); fclose(out); return 0; }