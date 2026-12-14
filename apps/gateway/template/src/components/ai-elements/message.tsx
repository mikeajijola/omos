import { memo } from "react";
import { Streamdown, defaultRemarkPlugins } from "streamdown";
import { definitionLists } from "../../lib/chat/definition-lists";
import "./message.css";

const remarkPlugins = [...Object.values(defaultRemarkPlugins), definitionLists];
const controls = { code: { copy: true, download: false }, table: false };
const linkSafety = { enabled: false };

export const MessageResponse = memo(function MessageResponse({
  children,
  streaming = false,
}: {
  children: string;
  streaming?: boolean;
}) {
  return (
    <Streamdown
      className="markdown-response"
      remarkPlugins={remarkPlugins}
      linkSafety={linkSafety}
      mode="streaming"
      isAnimating={streaming}
      parseIncompleteMarkdown={streaming}
      controls={controls}
      lineNumbers={false}
      dir="auto"
    >
      {children}
    </Streamdown>
  );
});
