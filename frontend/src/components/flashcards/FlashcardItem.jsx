import ChatMarkdown from "../chat/ChatMarkdown";

export default function FlashcardItem({ question, answer }) {
  return (
    <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5">
      <p className="text-blue-400 font-bold text-xs mb-1">QUESTION</p>
      <div className="text-sm mb-4">
        <ChatMarkdown>{question}</ChatMarkdown>
      </div>
      <p className="text-emerald-400 font-bold text-xs mb-1">ANSWER</p>
      <div className="text-sm">
        <ChatMarkdown>{answer}</ChatMarkdown>
      </div>
    </div>
  );
}
