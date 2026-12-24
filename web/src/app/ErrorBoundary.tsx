import { Component, type ReactNode } from "react";

/** 한 영역의 렌더 오류가 앱 전체를 흰 화면으로 만들지 않게 한다. */
export class ErrorBoundary extends Component<
  { message: string; resetKey?: string; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidUpdate(prev: { resetKey?: string }) {
    if (this.state.failed && prev.resetKey !== this.props.resetKey)
      this.setState({ failed: false });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className="stack" style={{ padding: "1rem" }}>
        <p>{this.props.message}</p>
        <div className="row">
          <button type="button" onClick={() => location.reload()}>
            새로고침
          </button>
        </div>
      </div>
    );
  }
}
