import { createContext } from "react";

export const RETURN_TO_MANUSCRIPT_EVENT = "novelfork:return-to-manuscript";

/** 只传给目标主稿纸，等章节正文、编辑器均就绪时消费一次。 */
export interface ChapterLocation {
  bookId: string;
  chapterNumber: number;
  quote: string;
  seq?: number;
  consumed: () => void;
}

export const ChapterLocationContext = createContext<ChapterLocation | null>(null);
