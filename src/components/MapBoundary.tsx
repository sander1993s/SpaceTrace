import { Component, type ReactNode } from 'react';

/** Renders nothing and reports the failure if the 3D map fails to load or render, so the caller can show the flat map. */
export default class MapBoundary extends Component<{ onError: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onError(); }
  render() { return this.state.failed ? null : this.props.children; }
}
