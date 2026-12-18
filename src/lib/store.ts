import { create } from 'zustand';

interface WorkerState {
  isMediaReady: boolean;
  isLowRam: boolean;
  setMediaReady: (ready: boolean) => void;
  setLowRam: (lowRam: boolean) => void;
}

export const useStore = create<WorkerState>((set) => ({
  isMediaReady: false,
  isLowRam: false,
  setMediaReady: (ready) => set({ isMediaReady: ready }),
  setLowRam: (lowRam) => set({ isLowRam: lowRam }),
}));
