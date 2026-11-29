import { describe, expect, it } from 'vitest';
import { formatResources, parseDf, readResources } from './resources.js';

const G = 2 ** 20; // df -k blocks per GB

describe('resources', () => {
  it('keeps real disks once and drops pseudo / tiny / WSL system mounts', () => {
    const df = `Filesystem Type 1024-blocks Used Available Capacity Mounted on
/dev/nvme0n1p2 ext4 ${100 * G} ${40 * G} ${60 * G} 40% /
tmpfs tmpfs ${4 * G} 0 ${4 * G} 0% /dev/shm
/dev/nvme0n1p1 vfat 524288 6000 518288 2% /boot/efi
/dev/nvme0n1p2 ext4 ${100 * G} ${40 * G} ${60 * G} 40% /var/snap/x
D:\\ 9p ${500 * G} ${100 * G} ${400 * G} 20% /mnt/d
none overlay ${50 * G} 0 ${50 * G} 0% /usr/lib/wsl/drivers
/dev/loop1 squashfs 65536 65536 0 100% /snap/core/1`;
    expect(parseDf(df)).toEqual([
      { mount: '/', total: 100 * 2 ** 30, used: 40 * 2 ** 30 },
      { mount: '/mnt/d', total: 500 * 2 ** 30, used: 100 * 2 ** 30 },
    ]);
  });

  it('reads this machine and formats it for a phone', async () => {
    const r = await readResources(50);
    expect(r.cpus).toBeGreaterThan(0);
    expect(r.memTotal).toBeGreaterThan(r.memAvailable);
    const text = formatResources({ ...r, machine: 'zbook', sessions: 2 });
    expect(text).toMatch(/^🖥 zbook/);
    expect(text).toMatch(/CPU .*% of \d+ cores/);
    expect(text).toMatch(/RAM .*%/);
    expect(formatResources({ machine: 'win', error: 'offline' } as any)).toBe('⚠️ win: offline');
  });
});
