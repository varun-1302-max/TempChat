export const MAX_P2P_FILE_SIZE_BYTES = 100 * 1024 * 1024; // 100 MB
const CHUNK_SIZE = 16 * 1024; // 16 KB (safe across WebRTC implementations)
const BUFFERED_AMOUNT_THRESHOLD = 256 * 1024;

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

export interface FileTransferItem {
  id: string;
  direction: 'send' | 'receive';
  fileName: string;
  fileSize: number;
  fileType: string;
  peerId: string;
  peerNickname: string;
  progress: number; // 0..100
  status: 'connecting' | 'transferring' | 'completed' | 'failed';
  downloadUrl?: string;
  error?: string;
}

type SignalPayload =
  | { kind: 'offer'; transferId: string; sdp: RTCSessionDescriptionInit }
  | { kind: 'answer'; transferId: string; sdp: RTCSessionDescriptionInit }
  | { kind: 'ice'; transferId: string; candidate: RTCIceCandidateInit };

interface FileMeta {
  type: 'meta';
  transferId: string;
  name: string;
  size: number;
  mime: string;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export class P2PFileTransferManager {
  private pcs = new Map<string, RTCPeerConnection>();
  private transfers = new Map<string, FileTransferItem>();
  private sendSignal: (targetParticipantId: string, payload: SignalPayload) => void;
  private onUpdate: (items: FileTransferItem[]) => void;

  constructor(
    sendSignal: (targetParticipantId: string, payload: SignalPayload) => void,
    onUpdate: (items: FileTransferItem[]) => void
  ) {
    this.sendSignal = sendSignal;
    this.onUpdate = onUpdate;
  }

  private emit(): void {
    this.onUpdate(Array.from(this.transfers.values()));
  }

  private patch(id: string, partial: Partial<FileTransferItem>): void {
    const existing = this.transfers.get(id);
    if (!existing) return;
    this.transfers.set(id, { ...existing, ...partial });
    this.emit();
  }

  private createPeerConnection(transferId: string, peerId: string): RTCPeerConnection {
    const pc = new RTCPeerConnection(RTC_CONFIG);
    this.pcs.set(transferId, pc);

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.sendSignal(peerId, {
          kind: 'ice',
          transferId,
          candidate: event.candidate.toJSON(),
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        const t = this.transfers.get(transferId);
        if (t && t.status !== 'completed') {
          this.patch(transferId, {
            status: 'failed',
            error: 'Peer connection lost (firewall/NAT may block direct P2P).',
          });
          this.closePc(transferId);
        }
      }
    };

    return pc;
  }

  private closePc(transferId: string): void {
    const pc = this.pcs.get(transferId);
    if (pc) {
      pc.close();
      this.pcs.delete(transferId);
    }
  }

  async sendFileToPeer(file: File, peerId: string, peerNickname: string): Promise<void> {
    if (file.size > MAX_P2P_FILE_SIZE_BYTES) {
      throw new Error('File exceeds the 100 MB P2P sharing limit.');
    }
    if (typeof RTCPeerConnection === 'undefined') {
      throw new Error('Your browser does not support WebRTC peer-to-peer file sharing.');
    }

    const transferId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.transfers.set(transferId, {
      id: transferId,
      direction: 'send',
      fileName: file.name,
      fileSize: file.size,
      fileType: file.type || 'application/octet-stream',
      peerId,
      peerNickname,
      progress: 0,
      status: 'connecting',
    });
    this.emit();

    const pc = this.createPeerConnection(transferId, peerId);
    const dc = pc.createDataChannel('tempchat-file', { ordered: true });
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = BUFFERED_AMOUNT_THRESHOLD;

    dc.onopen = () => {
      void this.streamFile(transferId, file, dc);
    };
    dc.onerror = () => {
      this.patch(transferId, { status: 'failed', error: 'Transfer channel error.' });
      this.closePc(transferId);
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.sendSignal(peerId, { kind: 'offer', transferId, sdp: offer });
  }

  private async streamFile(transferId: string, file: File, dc: RTCDataChannel): Promise<void> {
    try {
      this.patch(transferId, { status: 'transferring', progress: 0 });
      const meta: FileMeta = {
        type: 'meta',
        transferId,
        name: file.name,
        size: file.size,
        mime: file.type || 'application/octet-stream',
      };
      dc.send(JSON.stringify(meta));

      let offset = 0;
      while (offset < file.size) {
        if (dc.readyState !== 'open') {
          throw new Error('Channel closed during transfer');
        }
        if (dc.bufferedAmount > BUFFERED_AMOUNT_THRESHOLD * 2) {
          await new Promise<void>((resolve) => {
            const onLow = () => {
              dc.removeEventListener('bufferedamountlow', onLow);
              resolve();
            };
            dc.addEventListener('bufferedamountlow', onLow);
          });
        }
        const slice = file.slice(offset, offset + CHUNK_SIZE);
        const buf = await slice.arrayBuffer();
        dc.send(buf);
        offset += buf.byteLength;
        const pct = file.size > 0 ? Math.min(100, Math.round((offset / file.size) * 100)) : 100;
        this.patch(transferId, { progress: pct });
      }

      dc.send(JSON.stringify({ type: 'done', transferId }));
      this.patch(transferId, { status: 'completed', progress: 100 });
      setTimeout(() => this.closePc(transferId), 1500);
    } catch {
      this.patch(transferId, { status: 'failed', error: 'Failed while sending file.' });
      this.closePc(transferId);
    }
  }

  async handleSignal(fromPeerId: string, fromNickname: string, rawPayload: unknown): Promise<void> {
    if (!rawPayload || typeof rawPayload !== 'object') return;
    const payload = rawPayload as SignalPayload;
    if (!payload.transferId || typeof payload.transferId !== 'string') return;

    if (payload.kind === 'offer') {
      const pc = this.createPeerConnection(payload.transferId, fromPeerId);
      pc.ondatachannel = (event) => {
        this.setupReceiveChannel(payload.transferId, fromPeerId, fromNickname, event.channel);
      };
      await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.sendSignal(fromPeerId, { kind: 'answer', transferId: payload.transferId, sdp: answer });
      return;
    }

    const pc = this.pcs.get(payload.transferId);
    if (!pc) return;

    if (payload.kind === 'answer') {
      await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
    } else if (payload.kind === 'ice') {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
      } catch {
        // Ignore stale ICE candidate
      }
    }
  }

  private setupReceiveChannel(
    transferId: string,
    peerId: string,
    peerNickname: string,
    dc: RTCDataChannel
  ): void {
    dc.binaryType = 'arraybuffer';
    let meta: FileMeta | null = null;
    let receivedBytes = 0;
    const chunks: BlobPart[] = [];

    dc.onmessage = (event) => {
      if (typeof event.data === 'string') {
        try {
          const msg = JSON.parse(event.data) as { type?: string; name?: string; size?: number; mime?: string };
          if (msg.type === 'meta' && typeof msg.name === 'string' && typeof msg.size === 'number') {
            if (msg.size > MAX_P2P_FILE_SIZE_BYTES) {
              this.transfers.set(transferId, {
                id: transferId,
                direction: 'receive',
                fileName: msg.name,
                fileSize: msg.size,
                fileType: msg.mime || 'application/octet-stream',
                peerId,
                peerNickname,
                progress: 0,
                status: 'failed',
                error: 'Incoming file exceeds 100 MB limit.',
              });
              this.emit();
              this.closePc(transferId);
              return;
            }
            meta = {
              type: 'meta',
              transferId,
              name: msg.name,
              size: msg.size,
              mime: msg.mime || 'application/octet-stream',
            };
            this.transfers.set(transferId, {
              id: transferId,
              direction: 'receive',
              fileName: meta.name,
              fileSize: meta.size,
              fileType: meta.mime,
              peerId,
              peerNickname,
              progress: 0,
              status: 'transferring',
            });
            this.emit();
          } else if (msg.type === 'done' && meta) {
            const blob = new Blob(chunks, { type: meta.mime });
            const url = URL.createObjectURL(blob);
            this.patch(transferId, { status: 'completed', progress: 100, downloadUrl: url });
            this.closePc(transferId);
          }
        } catch {
          // Ignore malformed control frame
        }
        return;
      }

      if (!meta || !(event.data instanceof ArrayBuffer)) return;
      receivedBytes += event.data.byteLength;
      if (receivedBytes > MAX_P2P_FILE_SIZE_BYTES) {
        this.patch(transferId, { status: 'failed', error: 'Incoming file exceeded 100 MB limit.' });
        this.closePc(transferId);
        return;
      }
      chunks.push(event.data);
      const pct = meta.size > 0 ? Math.min(100, Math.round((receivedBytes / meta.size) * 100)) : 100;
      this.patch(transferId, { progress: pct });
    };
  }

  dismiss(transferId: string): void {
    const item = this.transfers.get(transferId);
    if (item?.downloadUrl) {
      URL.revokeObjectURL(item.downloadUrl);
    }
    this.closePc(transferId);
    this.transfers.delete(transferId);
    this.emit();
  }

  destroy(): void {
    for (const id of Array.from(this.pcs.keys())) {
      this.closePc(id);
    }
    for (const item of this.transfers.values()) {
      if (item.downloadUrl) {
        URL.revokeObjectURL(item.downloadUrl);
      }
    }
    this.transfers.clear();
  }
}
