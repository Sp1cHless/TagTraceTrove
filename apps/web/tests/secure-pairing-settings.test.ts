// @vitest-environment jsdom
import { mount, flushPromises } from '@vue/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import SecurePairingSettings from '../src/components/SecurePairingSettings.vue';
afterEach(()=>vi.unstubAllGlobals());
it('issues and displays actual server SVG/payload then revokes through protected desktop routes',async()=>{
 const calls: {path:string; options?:RequestInit}[]=[];
 vi.stubGlobal('fetch',vi.fn(async(path:string,options?:RequestInit)=>{
  calls.push({path,...(options?{options}: {})});
  if(path.endsWith('/status')) return Response.json({csrf:'test-csrf',devices:[{deviceId:'device',deviceName:'Phone',revoked:false}],addresses:[{address:'192.168.10.30',interface:'WLAN',virtual:false},{address:'172.26.0.1',interface:'vEthernet (WSL)',virtual:true}]});
  if(path.endsWith('/offer')) return Response.json({svg:'<svg xmlns="http://www.w3.org/2000/svg"/>',payload:{version:1,endpoint:'https://192.168.10.30:8766'}});
  return Response.json({devices:[{deviceId:'device',deviceName:'Phone',revoked:true}]});
 }));
 const wrapper=mount(SecurePairingSettings);
 await flushPromises();
 const address=wrapper.get('[data-testid="pairing-address"]');
 // The physical adapter is the default; a virtual adapter is offered but never preselected.
 expect((address.element as HTMLSelectElement).value).toBe('192.168.10.30');
 expect(address.findAll('option').map(option=>option.text())).toEqual(['WLAN · 192.168.10.30','vEthernet (WSL) · 172.26.0.1 (virtual)']);
 await address.setValue('172.26.0.1');
 await wrapper.findAll('button')[0]!.trigger('click');await flushPromises();
 expect(wrapper.get('img').attributes('src')).toContain('data:image/svg+xml');
 expect(wrapper.get('textarea').element.value).toContain('https://192.168.10.30:8766');
 const offer=calls.find(call=>call.path.endsWith('/offer'))!;
 expect(offer.options?.headers).toMatchObject({'x-t3-csrf':'test-csrf'});
 expect(offer.options?.body).toBe(JSON.stringify({address:'172.26.0.1'}));
 await wrapper.findAll('button').find(button=>button.text()==='Revoke device')!.trigger('click');await flushPromises();
 expect(wrapper.text()).toContain('revoked');
 expect(calls.at(-1)!.options?.body).toBe(JSON.stringify({deviceId:'device'}));
 wrapper.unmount();
});
it('requires typed library identity and owner PID before explicit recovery without clearing offline work', async () => {
 const calls: string[] = [];
 vi.stubGlobal('fetch', vi.fn(async (path: string, options?: RequestInit) => {
  if (path.endsWith('/status')) return Response.json({ csrf: 'csrf', devices: [], recovery: { libraryId: 'library', message: 'stale lock' } });
  calls.push(options?.body as string); return Response.json({ recovered: true });
 }));
 const wrapper = mount(SecurePairingSettings);
 await flushPromises();
 await wrapper.findAll('button').find(button => button.text() === 'Authorized devices')!.trigger('click'); await flushPromises();
 expect(wrapper.find('[data-testid="pairing-recovery"]').exists()).toBe(true);
 expect(wrapper.get('[data-testid="recover-lock"]').attributes('disabled')).toBeDefined();
 await wrapper.get('[data-testid="confirm-library"]').setValue('library');
 await wrapper.get('[data-testid="confirm-owner"]').setValue('123');
 await wrapper.get('[data-testid="recover-lock"]').trigger('click'); await flushPromises();
 expect(calls).toEqual([JSON.stringify({ libraryId: 'library', ownerPid: 123, action: 'recover-lock' })]);
 expect(wrapper.text()).toContain('offline copy and queued edits'); wrapper.unmount();
});
