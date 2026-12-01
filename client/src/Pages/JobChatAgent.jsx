import React, { useState, useEffect, useRef } from "react";
import { useAuth } from "../context/AuthContext";
import { useNavigate } from "react-router-dom";
import ProPricingSelector from "../Components/ProPricingSelector";

// The auth cookie covers the onboarding flow, but inside the manager dashboard
// the session is carried by the token in localStorage — send both.
function authHeaders() {
    const headers = { "Content-Type": "application/json" };
    try {
        const token = JSON.parse(localStorage.getItem("userInfo"))?.data?.accessToken;
        if (token) headers.Authorization = `Bearer ${token}`;
    } catch {
        // no stored token — fall back to the cookie
    }
    return headers;
}

async function callJobChat({ mode, history }) {
    const backendUrl = import.meta.env.VITE_BACKEND_URL;
    const response = await fetch(`${backendUrl}/api/manager/job-chat`, {
        method: "POST",
        headers: authHeaders(),
        credentials: "include",
        body: JSON.stringify({ mode, history }),
    });
    if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err?.message || `HTTP ${response.status}`);
    }
    const data = await response.json();
    return data.content || "";
}

/**
 * AI chat that interviews the user about a role and creates the job for them.
 *
 * Used standalone in the /register-first-job onboarding flow, where finishing
 * leads into plan selection. When embedded elsewhere (e.g. the manager
 * dashboard's Create Job), pass `onComplete` to handle the finish yourself and
 * `onBack` to show a back control.
 */
export default function JobChatAgent({ onComplete, onBack, initialMessage = "" }) {
    const [messages, setMessages] = useState([]);
    // Text the manager already typed elsewhere (e.g. the control centre) is
    // waiting in the box so they can send it as their first answer.
    const [input, setInput] = useState(initialMessage);
    const [isTyping, setIsTyping] = useState(true);
    const [isFinished, setIsFinished] = useState(false);
    const [showPricing, setShowPricing] = useState(false);

    const { user } = useAuth();
    const navigate = useNavigate();

    const historyRef = useRef([]);
    const chatContainerRef = useRef(null);
    const initializedRef = useRef(false);
    const inputRef = useRef(null);

    useEffect(() => {
        if (initializedRef.current) return;
        initializedRef.current = true;

        const initChat = async () => {
            try {
                const openingPrompt = "Hello, please introduce yourself and ask for the very first item.";
                const tempHistory = [...historyRef.current, { role: "user", content: openingPrompt }];
                const botText = await callJobChat({ mode: "chat", history: tempHistory });

                historyRef.current = [...tempHistory, { role: "assistant", content: botText }];
                setMessages([{ sender: "bot", text: botText }]);
            } catch (error) {
                console.error("Failed to initialize chat:", error);
                setMessages([{ sender: "bot", text: `Error: ${error.message}` }]);
            } finally {
                setIsTyping(false);
            }
        };

        if (user) initChat();
    }, [user]);

    useEffect(() => {
        if (chatContainerRef.current) {
            chatContainerRef.current.scrollTo({
                top: chatContainerRef.current.scrollHeight,
                behavior: "smooth"
            });
        }
    }, [messages, isTyping]);

    // The box stays enabled while the bot replies so the caret is never dropped,
    // but scrolling/re-render can still steal focus — put it back when the bot
    // finishes so the user can keep answering without clicking the box again.
    useEffect(() => {
        if (!isTyping && !isFinished) {
            inputRef.current?.focus();
        }
    }, [isTyping, isFinished]);

    const extractAndCreateJob = async (history) => {
        try {
            let rawJsonString = await callJobChat({ mode: "extract", history });

            rawJsonString = rawJsonString
                .replace(/^```json\s*/gi, '')
                .replace(/^```\s*/gi, '')
                .replace(/```\s*$/gi, '')
                .trim();

            console.log("Raw OpenAI JSON:", rawJsonString);
            const jobData = JSON.parse(rawJsonString);
            console.log("Parsed job data:", jobData);

            const validTypes = ['remote', 'onsite', 'hybrid'];
            const sanitizedType = validTypes.includes(String(jobData.type || '').toLowerCase())
                ? String(jobData.type).toLowerCase()
                : 'onsite';

            // AuthContext stores user with `id` (not `_id`). Fall back to localStorage for safety.
            const storedUserInfo = JSON.parse(localStorage.getItem("userInfo") || "{}");
            const resolvedManagerId = user?.id || user?._id || storedUserInfo?.data?.user?._id;

            // The manager's company is stored in `companys` as an ObjectId reference
            // (or, when populated, an object). Pass the id as companyId so the backend
            // can resolve and store the real company name on the job. When there is
            // none here (stale login snapshot, or an admin-assigned company), send no
            // company and the backend looks up the manager's company itself.
            const companyRef = storedUserInfo?.data?.user?.companys?.[0] || user?.companys?.[0];
            const resolvedCompanyId = typeof companyRef === "object" ? companyRef?._id : companyRef;
            const resolvedCompanyName = typeof companyRef === "object" ? companyRef?.name : undefined;

            const finalPayload = {
                jobtitle: String(jobData.jobtitle || "Untitled Role"),
                description: String(jobData.description || ""),
                location: String(jobData.location || ""),
                type: sanitizedType,
                employmentType: String(jobData.employmentType || "Full-time"),
                salary: {
                    min: Number(jobData.salary?.min) || 0,
                    max: Number(jobData.salary?.max) || 0,
                },
                skills: Array.isArray(jobData.skills) ? jobData.skills.map(String) : [],
                experience: Number(jobData.experience) || 0,
                // Optional 0-100 threshold; null when the manager declined to set one.
                cvStrengthCutoff: Number.isFinite(Number(jobData.cvStrengthCutoff))
                    ? Number(jobData.cvStrengthCutoff)
                    : null,
                intake: jobData.intake && typeof jobData.intake === "object" ? jobData.intake : undefined,
                keyResponsibilities: Array.isArray(jobData.keyResponsibilities) ? jobData.keyResponsibilities.map(String) : [],
                preferredQualifications: Array.isArray(jobData.preferredQualifications) ? jobData.preferredQualifications.map(String) : [],
                openpositions: Number(jobData.openpositions) || 1,
                managerId: resolvedManagerId,
                companyId: resolvedCompanyId || undefined,
                company: resolvedCompanyName || undefined,
                priority: [],
                internalNotes: "Generated via AI Job Assistant",
                resumeAnalysisPoints: [],
            };
            console.log("Resolved managerId:", resolvedManagerId);

            console.log("Final payload to backend:", finalPayload);

            const backendUrl = import.meta.env.VITE_BACKEND_URL;
            const res = await fetch(`${backendUrl}/api/manager/create-job`, {
                method: "POST",
                headers: authHeaders(),
                credentials: "include",
                body: JSON.stringify(finalPayload),
            });

            if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                throw new Error(errData.message || `Server error ${res.status}`);
            }
            const created = await res.json().catch(() => ({}));

            // Embedded (dashboard) callers handle the finish themselves; the
            // onboarding flow falls through to plan selection.
            if (typeof onComplete === "function") {
                setMessages((prev) => [...prev, { sender: "bot", text: "✅ Your job has been created and published successfully! Taking you back to your jobs…" }]);
                setTimeout(() => onComplete(created?.job), 2000);
            } else {
                setMessages((prev) => [...prev, { sender: "bot", text: "✅ Your job has been created and published successfully! Loading your plan options..." }]);
                setTimeout(() => setShowPricing(true), 2000);
            }

        } catch (error) {
            console.error("Job creation error:", error);
            setMessages((prev) => [...prev, { sender: "bot", text: `❌ Error: ${error.message}` }]);
        } finally {
            setIsTyping(false);
        }
    };

    const handleSend = async (e) => {
        e?.preventDefault();
        if (!input.trim() || isTyping || isFinished) return;

        const userText = input.trim();
        setMessages((prev) => [...prev, { sender: "user", text: userText }]);
        setInput("");
        setIsTyping(true);

        try {
            historyRef.current = [...historyRef.current, { role: "user", content: userText }];

            const botText = await callJobChat({ mode: "chat", history: historyRef.current });
            historyRef.current = [...historyRef.current, { role: "assistant", content: botText }];

            let displayText = botText;
            if (botText.includes("[FINISHED]")) {
                setIsFinished(true);
                displayText = botText.replace("[FINISHED]", "").trim();
                setIsTyping(true);
                extractAndCreateJob(historyRef.current);
            }

            setMessages((prev) => [...prev, { sender: "bot", text: displayText }]);
            if (!botText.includes("[FINISHED]")) {
                setIsTyping(false);
            }
        } catch (error) {
            console.error("Chat error:", error);
            setMessages((prev) => [...prev, { sender: "bot", text: "I encountered an error. Could you repeat that?" }]);
            setIsTyping(false);
        }
    };

    // Show pricing selector after job creation is complete
    if (showPricing) {
        return <ProPricingSelector />;
    }

    return (
        <div className="flex flex-col h-[600px] w-full max-w-2xl mx-auto bg-white rounded-2xl shadow-xl border border-gray-200 overflow-hidden font-sans">
            <div className="bg-gradient-to-r from-blue-600 to-indigo-600 p-4 flex items-center gap-3 shadow-sm">
                {typeof onBack === "function" && (
                    <button
                        type="button"
                        onClick={onBack}
                        aria-label="Back"
                        className="text-white/80 hover:text-white text-xl font-bold leading-none px-1"
                    >
                        ←
                    </button>
                )}
                <div className="w-10 h-10 bg-white/20 backdrop-blur-sm rounded-full flex items-center justify-center shadow-inner border border-white/30">
                    <span className="text-xl">🤖</span>
                </div>
                <div>
                    <h3 className="text-white font-semibold text-lg leading-tight">AI Job Assistant</h3>
                    <p className="text-blue-100 text-xs font-medium flex items-center gap-1">
                        <span className={`w-2 h-2 ${isFinished ? 'bg-gray-400' : 'bg-green-400'} rounded-full inline-block ${!isFinished && 'animate-pulse'}`}></span>
                        {isFinished ? "Processing..." : "Online"}
                    </p>
                </div>
            </div>

            <div ref={chatContainerRef} className="flex-1 bg-[#F8FAFC] p-5 overflow-y-auto space-y-5">
                {messages.map((msg, index) => (
                    <div key={index} className={`flex ${msg.sender === "user" ? "justify-end" : "justify-start"}`}>
                        {msg.sender === "bot" && (
                            <div className="w-8 h-8 rounded-full bg-blue-100 text-xl flex items-center justify-center mr-2 shadow-sm border border-blue-200 flex-shrink-0">
                                🤖
                            </div>
                        )}
                        <div className={`max-w-[80%] rounded-2xl px-5 py-3.5 shadow-sm text-sm leading-relaxed ${msg.sender === "user"
                            ? "bg-blue-600 text-white rounded-tr-[4px]"
                            : msg.text.includes("✅")
                                ? "bg-green-50 border border-green-200 text-green-700 rounded-tl-[4px]"
                                : msg.text.includes("❌")
                                    ? "bg-red-50 border border-red-200 text-red-700 rounded-tl-[4px]"
                                    : "bg-white border border-gray-200 text-gray-700 rounded-tl-[4px]"
                            }`}>
                            {msg.text}
                        </div>
                    </div>
                ))}

                {isTyping && (
                    <div className="flex justify-start items-center">
                        <div className="w-8 h-8 rounded-full bg-blue-100 text-xl flex items-center justify-center mr-2 shadow-sm border border-blue-200 flex-shrink-0">🤖</div>
                        <div className="bg-white border border-gray-200 rounded-2xl rounded-tl-[4px] px-4 py-4 shadow-sm flex gap-1.5 items-center">
                            <div className="w-1.5 h-1.5 bg-blue-400 rounded-full animate-bounce"></div>
                            <div className="w-1.5 h-1.5 bg-blue-400 rounded-full animate-bounce" style={{ animationDelay: '0.2s' }}></div>
                            <div className="w-1.5 h-1.5 bg-blue-400 rounded-full animate-bounce" style={{ animationDelay: '0.4s' }}></div>
                        </div>
                    </div>
                )}
            </div>

            <div className="p-4 bg-white border-t border-gray-100">
                <form onSubmit={handleSend} className="relative flex items-center">
                    {/* Only the finished state disables the box. Disabling it while the bot
                        is typing blurred it after every message, forcing the user to click
                        back in; handleSend already ignores sends while it's busy. */}
                    <input
                        ref={inputRef}
                        type="text"
                        value={input}
                        onChange={(e) => setInput(e.target.value)}
                        placeholder={isFinished ? "Session complete! Processing..." : "Type your answer here..."}
                        disabled={isFinished}
                        autoFocus
                        autoComplete="off"
                        className="w-full pl-5 pr-14 py-4 bg-gray-50 border border-gray-200 rounded-full focus:outline-none focus:ring-2 focus:ring-blue-500 focus:bg-white transition-all disabled:opacity-50 text-sm"
                    />
                    <button
                        type="submit"
                        disabled={!input.trim() || isTyping || isFinished}
                        className="absolute right-2 p-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-full transition-all disabled:opacity-30 disabled:cursor-not-allowed shadow-sm flex items-center justify-center transform active:scale-95"
                    >
                        <svg className="w-4 h-4 translate-x-[1px] translate-y-[-1px]" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2.5">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"></path>
                        </svg>
                    </button>
                </form>
            </div>
        </div>
    );
}
