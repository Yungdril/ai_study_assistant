import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";
import "../../styles/markdown-math.css";
import normalizeMarkdownSource from "./normalizeMarkdownSource";

export default function MarkdownRenderer({ children, components, className = "" }) {
  const source = normalizeMarkdownSource(children);

  return (
    <div className={`markdown-math min-w-0 max-w-full overflow-x-auto ${className}`.trim()}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex]}
        components={components}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
}
