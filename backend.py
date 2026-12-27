import os
import re

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from rank_bm25 import BM25Okapi
from youtube_transcript_api import YouTubeTranscriptApi, TranscriptsDisabled, NoTranscriptFound
from langchain_text_splitters import RecursiveCharacterTextSplitter
from langchain_groq import ChatGroq
from langchain_core.prompts import PromptTemplate
from langchain_core.output_parsers import StrOutputParser

load_dotenv()

if not os.getenv("GROQ_API_KEY"):
    raise RuntimeError(
        "GROQ_API_KEY not found. Add it to your .env file or Render environment variables."
    )

STOPWORDS = {
    "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
    "in", "on", "at", "to", "for", "of", "with", "by", "from", "as", "it",
    "this", "that", "these", "those", "and", "or", "but", "if", "so", "not",
    "what", "which", "who", "whom", "how", "when", "where", "why", "do",
    "does", "did", "can", "could", "will", "would", "should", "about", "me",
    "you", "your", "my", "we", "our", "they", "their", "video", "youtube",
}

app = FastAPI(title="YouTube RAG Backend")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

llm = ChatGroq(model="openai/gpt-oss-120b", temperature=0.3)
parser = StrOutputParser()

rag_prompt = PromptTemplate(
    template="""You are a helpful assistant answering questions about a YouTube video.
Answer ONLY using the provided transcript context below.
If the context is insufficient to answer fully, say so clearly and do not guess.
Note any obvious auto-caption errors if relevant.

Context:
{context}

Question: {question}
Answer:""",
    input_variables=["context", "question"],
)

single_summary_prompt = PromptTemplate(
    template="""Summarize this YouTube video transcript clearly using short section headings and concise bullet points.
Do not invent information outside the transcript.

Transcript:
{transcript}

Summary:""",
    input_variables=["transcript"],
)

map_prompt = PromptTemplate(
    template="""Summarize the key points from this section of a video transcript concisely in bullet points.
Do not invent information outside the text.

Transcript section:
{section}

Key points:""",
    input_variables=["section"],
)

reduce_prompt = PromptTemplate(
    template="""Combine the following section summaries from a single YouTube video into one clear, well-structured summary with short headings and bullet points.
Remove duplicates and keep the most important ideas.

Section summaries:
{summaries}

Final summary:""",
    input_variables=["summaries"],
)

rag_chain = rag_prompt | llm | parser
single_summary_chain = single_summary_prompt | llm | parser
map_chain = map_prompt | llm | parser
reduce_chain = reduce_prompt | llm | parser

# Simple in-memory caches (lightweight, ~no RAM overhead)
_transcript_cache: dict[str, str] = {}
_index_cache: dict[str, tuple[list[str], BM25Okapi]] = {}
_summary_cache: dict[str, str] = {}


class AskRequest(BaseModel):
    url: str
    question: str
    transcript: str | None = None


class SummarizeRequest(BaseModel):
    url: str
    transcript: str | None = None


def extract_video_id(url_or_id: str) -> str:
    text = url_or_id.strip()
    match = re.search(r"(?:v=|youtu\.be/|shorts/)([A-Za-z0-9_-]{11})", text)
    if match:
        return match.group(1)
    if re.fullmatch(r"[A-Za-z0-9_-]{11}", text):
        return text
    raise ValueError(f"Could not extract a valid YouTube video ID from: {url_or_id!r}")


def tokenize(text: str) -> list[str]:
    words = re.findall(r"[a-z0-9']+", text.lower())
    filtered = [w for w in words if w not in STOPWORDS and len(w) > 1]
    return filtered or words


def get_transcript(video_id: str, provided_transcript: str | None = None) -> str:
    if provided_transcript and provided_transcript.strip():
        text = provided_transcript.strip()
        _transcript_cache[video_id] = text
        return text
    if video_id in _transcript_cache:
        return _transcript_cache[video_id]
    try:
        ytt_api = YouTubeTranscriptApi()
        transcript_list = ytt_api.fetch(video_id, languages=["en"])
        transcript = " ".join(chunk.text for chunk in transcript_list)
        _transcript_cache[video_id] = transcript
        return transcript
    except TranscriptsDisabled as exc:
        raise HTTPException(status_code=400, detail="Captions are disabled for this video.") from exc
    except NoTranscriptFound as exc:
        raise HTTPException(status_code=400, detail="No English transcript found for this video.") from exc
    except Exception as exc:
        raise HTTPException(
            status_code=500,
            detail=f"Failed to fetch transcript: {exc}",
        ) from exc


def get_index(video_id: str, provided_transcript: str | None = None) -> tuple[list[str], BM25Okapi]:
    if video_id in _index_cache and not (provided_transcript and provided_transcript.strip()):
        return _index_cache[video_id]

    transcript = get_transcript(video_id, provided_transcript)
    splitter = RecursiveCharacterTextSplitter(chunk_size=1000, chunk_overlap=200)
    chunks = splitter.split_text(transcript)
    tokenized_chunks = [tokenize(chunk) for chunk in chunks]
    bm25 = BM25Okapi(tokenized_chunks)
    _index_cache[video_id] = (chunks, bm25)
    return chunks, bm25


def retrieve_top_chunks(chunks: list[str], bm25: BM25Okapi, question: str, k: int = 6) -> list[str]:
    if len(chunks) <= k:
        return chunks
    query_tokens = tokenize(question)
    scores = bm25.get_scores(query_tokens)
    top_indices = sorted(range(len(scores)), key=lambda i: scores[i], reverse=True)[:k]
    # Keep selected chunks in chronological order for better LLM comprehension
    top_indices.sort()
    return [chunks[i] for i in top_indices]


@app.get("/")
def root():
    return {"service": "YouTube RAG Backend", "status": "ok"}


@app.get("/health")
def health():
    return {"status": "ok"}


@app.post("/ask")
def ask(req: AskRequest):
    question = req.question.strip()
    if not question:
        raise HTTPException(status_code=400, detail="Question cannot be empty.")

    try:
        video_id = extract_video_id(req.url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    try:
        chunks, bm25 = get_index(video_id, req.transcript)
        top_chunks = retrieve_top_chunks(chunks, bm25, question, k=6)
        context = "\n\n".join(top_chunks)
        answer = rag_chain.invoke({"context": context, "question": question})
        return {"video_id": video_id, "answer": answer}
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"{type(exc).__name__}: {exc}") from exc


@app.post("/summarize")
def summarize(req: SummarizeRequest):
    try:
        video_id = extract_video_id(req.url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if video_id in _summary_cache:
        return {"video_id": video_id, "summary": _summary_cache[video_id], "cached": True}

    try:
        transcript = get_transcript(video_id, req.transcript)

        # Fast single-pass summary for shorter videos (<= ~35 min)
        if len(transcript) <= 45000:
            summary = single_summary_chain.invoke({"transcript": transcript})
        else:
            # Larger chunks + parallel map calls cut summarization time dramatically
            section_splitter = RecursiveCharacterTextSplitter(chunk_size=24000, chunk_overlap=400)
            sections = section_splitter.split_text(transcript)
            section_summaries = map_chain.batch(
                [{"section": sec} for sec in sections],
                config={"max_concurrency": 4},
            )
            summary = reduce_chain.invoke({"summaries": "\n\n".join(section_summaries)})

        _summary_cache[video_id] = summary
        return {"video_id": video_id, "summary": summary, "cached": False}
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"{type(exc).__name__}: {exc}") from exc


if __name__ == "__main__":
    import uvicorn

    host = os.getenv("HOST", "127.0.0.1")
    port = int(os.getenv("PORT", "8000"))
    uvicorn.run(app, host=host, port=port)
