#!/usr/bin/env python3
"""
GGUF 架构重标记工具：把 general.architecture 与所有 KV key / tensor 名的
架构前缀从 A 改成 B。

用途（MiniCPM5 实测踩坑）：
  官方 openbmb/MiniCPM5-2B-GGUF 的 GGUF 里 general.architecture = "llama"，
  但 MiniCPM5 的实际结构（42 层 / n_head_kv=2 / 特殊 GQA 布局）需要
  llama.cpp 的 minicpm5 代码路径。按 "llama" 加载 → 权重错配 → 输出
  完全是无意义 token 碎片（实测 tok/s 正常但内容乱码）。

  本脚本把：
    general.architecture = "llama"  →  "minicpm5"
    llama.<hparam>                  →  minicpm5.<hparam>
    llama.<tensor_name>             →  minicpm5.<tensor_name>

★ GGUF 格式要点（踩坑记录）：
  1. 所有字符串（key、value、tensor 名）前都有 **32 字节对齐 padding**，
     padding 长度 = (-当前绝对偏移) % 32。重写时必须重新计算，
     否则 llama.cpp 报 "failed to read key-value pairs"。
  2. 数组的原始字节布局 = [atype:u32][n:u64][elem...]，
     string 元素在数组内仍带 [len:u64] 前缀。
  3. KV 区的结束位置决定 tensor 区的起点 —— 改了 key 长度后，
     后面所有偏移都会变，所以必须整段重写而不是原地补丁。

用法：
  python3 scripts/gguf_retag_arch.py in.gguf out.gguf llama minicpm5
"""
import os
import struct
import sys

# GGUF 类型 → 固定字节数
NUM_SIZES = {0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1,
              10: 8, 11: 8, 12: 8}
ALIGN = 32


def _read_exact(f, n):
    b = f.read(n)
    if len(b) != n:
        raise EOFError(f"需要 {n} 字节，只读到 {len(b)}")
    return b


def _read_u32(f):
    return struct.unpack('<I', _read_exact(f, 4))[0]


def _read_u64(f):
    return struct.unpack('<Q', _read_exact(f, 8))[0]


def _read_str(f):
    """读一个（带 padding 的）字符串"""
    n = _read_u64(f)
    s = _read_exact(f, n).decode('utf-8')
    # 读掉 padding：下一个字段必须 32 字节对齐
    pos = f.tell()
    pad = (-pos) % ALIGN
    if pad:
        _read_exact(f, pad)
    return s


def _write_str(f, s):
    """写一个（带 padding 的）字符串"""
    b = s.encode('utf-8')
    f.write(struct.pack('<Q', len(b)))
    f.write(b)
    pos = f.tell()
    pad = (-pos) % ALIGN
    if pad:
        f.write(b'\x00' * pad)


def _read_value(f, vtype):
    """读一个 KV value，返回 (原始字节, vtype)

    ★ array 布局：[atype:u32][n:u64][elem...]
      string 元素在数组内的原始字节含 [len:u64] 前缀。
    """
    if vtype == 8:
        n = _read_u64(f)
        return _read_exact(f, n), 8
    if vtype == 9:
        atype = _read_u32(f)
        n = _read_u64(f)
        out = bytearray()
        out += struct.pack('<I', atype)
        out += struct.pack('<Q', n)
        for _ in range(n):
            if atype == 8:
                slen = _read_u64(f)
                out += struct.pack('<Q', slen)
                out += _read_exact(f, slen)
            elif atype == 9:
                vb, _ = _read_value(f, 9)
                out += vb
            else:
                out += _read_exact(f, NUM_SIZES[atype])
        return bytes(out), 9
    if vtype in NUM_SIZES:
        return _read_exact(f, NUM_SIZES[vtype]), vtype
    raise ValueError(f"未知 GGUF 类型 {vtype}")


def _skip_array_elem(buf, off, vtype):
    """跳过 array 里的一个元素，返回新的 offset"""
    if vtype == 8:
        slen = struct.unpack('<Q', buf[off:off + 8])[0]
        return off + 8 + slen
    if vtype == 9:
        atype = struct.unpack('<I', buf[off:off + 4])[0]
        n = struct.unpack('<Q', buf[off + 4:off + 12])[0]
        o = off + 12
        for _ in range(n):
            o = _skip_array_elem(buf, o, atype)
        return o
    return off + NUM_SIZES[vtype]


def _rewrite_value(vtype, vbytes, old_arch, new_arch):
    """重写一个 KV value 里的架构前缀（string / array-of-string）"""
    if vtype == 8:
        val = vbytes.decode('utf-8')
        if val == old_arch:
            val = new_arch
        elif val.startswith(old_arch + "."):
            val = new_arch + val[len(old_arch):]
        return val.encode('utf-8'), vtype
    if vtype == 9:
        atype = struct.unpack('<I', vbytes[0:4])[0]
        n = struct.unpack('<Q', vbytes[4:12])[0]
        if atype == 8:
            off = 12
            parts = []
            for _ in range(n):
                slen = struct.unpack('<Q', vbytes[off:off + 8])[0]
                off += 8
                s = vbytes[off:off + slen].decode('utf-8')
                off += slen
                if s == old_arch:
                    s = new_arch
                elif s.startswith(old_arch + "."):
                    s = new_arch + s[len(old_arch):]
                parts.append(s)
            buf = bytearray(struct.pack('<I', 8) + struct.pack('<Q', n))
            for s in parts:
                b = s.encode('utf-8')
                buf += struct.pack('<Q', len(b)) + b
            return bytes(buf), vtype
        if atype == 9:
            off = 12
            buf = bytearray(struct.pack('<I', 9) + struct.pack('<Q', n))
            for _ in range(n):
                end = _skip_array_elem(vbytes, off, 9)
                nv, _ = _rewrite_value(9, vbytes[off:end], old_arch, new_arch)
                buf += nv
                off = end
            return bytes(buf), vtype
    return vbytes, vtype


def parse(src):
    """解析 GGUF 头，返回 (version, kvs, tensors, data_start)"""
    with open(src, 'rb') as f:
        magic = _read_exact(f, 4)
        if magic != b'GGUF':
            raise ValueError("不是 GGUF 文件")
        version = _read_u32(f)
        n_tensors = _read_u64(f)
        n_kv = _read_u64(f)
        kvs = []
        for _ in range(n_kv):
            key = _read_str(f)
            vtype = _read_u32(f)
            vbytes, _ = _read_value(f, vtype)
            kvs.append((key, vtype, vbytes))
        tensors = []
        for _ in range(n_tensors):
            name = _read_str(f)
            n_dims = _read_u32(f)
            dims = [_read_u64(f) for _ in range(n_dims)]
            ttype = _read_u32(f)
            offset = _read_u64(f)
            tensors.append((name, dims, ttype, offset))
        data_start = f.tell()
    return version, kvs, tensors, data_start


def retag(src, dst, old_arch, new_arch):
    version, kvs, tensors, data_start = parse(src)
    print(f"源: {src}")
    print(f"  version={version} kv={len(kvs)} tensors={len(tensors)}")

    # 1) 重写 KV
    new_kvs = []
    renamed_kv = 0
    for key, vtype, vbytes in kvs:
        nkey = key
        if key.startswith(old_arch + "."):
            nkey = new_arch + key[len(old_arch):]
            renamed_kv += 1
        nvbytes, _ = _rewrite_value(vtype, vbytes, old_arch, new_arch)
        new_kvs.append((nkey, vtype, nvbytes))

    # 2) 重写 tensor 名
    new_tensors = []
    renamed_t = 0
    for name, dims, ttype, offset in tensors:
        nname = name
        if name.startswith(old_arch + "."):
            nname = new_arch + name[len(old_arch):]
            renamed_t += 1
        new_tensors.append((nname, dims, ttype, offset))

    print(f"  KV key 改名: {renamed_kv}  tensor 名改名: {renamed_t}")
    print(f"  架构标记: {old_arch} → {new_arch}")

    # 3) 写新文件
    with open(dst, 'wb') as f:
        f.write(b'GGUF')
        f.write(struct.pack('<I', version))
        f.write(struct.pack('<Q', len(new_tensors)))
        f.write(struct.pack('<Q', len(new_kvs)))
        for key, vtype, vbytes in new_kvs:
            _write_str(f, key)
            f.write(struct.pack('<I', vtype))
            f.write(vbytes)
        for name, dims, ttype, offset in new_tensors:
            _write_str(f, name)
            f.write(struct.pack('<I', len(dims)))
            for d in dims:
                f.write(struct.pack('<Q', d))
            f.write(struct.pack('<I', ttype))
            f.write(struct.pack('<Q', offset))
        # 数据区原样复制（tensor offset 是相对 data_start 的，不受头部变化影响）
        with open(src, 'rb') as sf:
            sf.seek(data_start)
            while True:
                chunk = sf.read(1 << 22)
                if not chunk:
                    break
                f.write(chunk)

    print(f"  写入 {dst}  {os.path.getsize(dst)/2**20:.0f} MiB")


if __name__ == "__main__":
    if len(sys.argv) != 5:
        print(__doc__)
        sys.exit(1)
    retag(sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4])
