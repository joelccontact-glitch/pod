import { GoogleGenAI } from '@google/genai';
import { db } from '@/lib/firebase-admin';
import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { sanitizeSpelling, getStrictSpellingInstruction, generateImageWithVisionRetry, buildEnforced2DVectorPrompt, fetchLikedDesignsSummary } from '@/lib/spelling-verifier';
import { getAnimalAffinityInstruction } from '@/lib/animal-affinities';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

export async function POST(req: Request) {
  try {
    const { imageBase64, prompt, isPreview, styleId, catchphrase: rawCatchphrase, autoPhrase, title: presetTitle, presetId: stickerPresetId } = await req.json();

    if (!prompt) {
      return NextResponse.json({ success: false, error: 'Prompt is required' }, { status: 400 });
    }

    const catchphrase = rawCatchphrase ? sanitizeSpelling(rawCatchphrase) : null;
    const spellingInstruction = getStrictSpellingInstruction(catchphrase || undefined, autoPhrase);
    const affinityInstruction = getAnimalAffinityInstruction(prompt);

    // Strip data URL prefix if present
    const base64Data = imageBase64 ? imageBase64.replace(/^data:image\/\w+;base64,/, "") : "";

    let newPrompt = sanitizeSpelling(prompt);
    const lowerScan = `${presetTitle || ''} ${prompt || ''}`.toLowerCase();
    const isSticker = (
      lowerScan.includes('sticker') ||
      lowerScan.includes('스티커') ||
      lowerScan.includes('die-cut') ||
      lowerScan.includes('terrarium') ||
      lowerScan.includes('테라리움') ||
      lowerScan.includes('vivarium') ||
      lowerScan.includes('비바리움') ||
      lowerScan.includes('saltaquarium') ||
      lowerScan.includes('해수어항') ||
      lowerScan.includes('freshaquarium') ||
      lowerScan.includes('열대어어항') ||
      lowerScan.includes('booktok') ||
      lowerScan.includes('북톡') ||
      lowerScan.includes('dessert') ||
      lowerScan.includes('디저트') ||
      lowerScan.includes('socialbattery') ||
      lowerScan.includes('사회적 배터리') ||
      lowerScan.includes('hangul') ||
      lowerScan.includes('한글') ||
      lowerScan.includes('christmas') ||
      lowerScan.includes('크리스마스') ||
      lowerScan.includes('halloween') ||
      lowerScan.includes('할로윈') ||
      lowerScan.includes('thanksgiving') ||
      lowerScan.includes('추수감사절') ||
      lowerScan.includes('master cover') ||
      lowerScan.includes('마스터 썸네일') ||
      lowerScan.includes('마스터 표지')
    );
    const promptLower = prompt.toLowerCase();
    const isTemplatePrompt = (
      promptLower.includes('die-cut') ||
      promptLower.includes('master cover') ||
      promptLower.includes('sticker bundle') ||
      promptLower.includes('etsy digital sticker') ||
      promptLower.includes('20+ cute') ||
      promptLower.includes('20+ sticker') ||
      promptLower.includes('master cover graphic')
    );

    let productInfo: any = { 
      title: presetTitle || (isSticker ? `[MOCK] Image derived Sticker` : `[MOCK] Image derived T-Shirt`), 
      tags: isSticker ? ["sticker", "digital download", "die cut", "png"] : ["mock", "derived"] 
    };
    let styleData: any = null;

    if (process.env.GEMINI_API_KEY) {
      if (styleId && process.env.FIREBASE_PROJECT_ID) {
        const styleDoc = await db.collection('styles').doc(styleId).get();
        if (styleDoc.exists) {
          styleData = styleDoc.data();
        }
      }

      const { likedDesigns, likedPromptSummary } = await fetchLikedDesignsSummary(db, 3);
      const likedInstruction = likedDesigns.length > 0 ? `\nCRITICAL #1 MASTER BENCHMARK: The user LIKED (HEARTED) these favorite designs. Ensure the style matches their aesthetic:\n${likedPromptSummary}\n` : '';

      let typographyInstruction = '';
      if (catchphrase) {
        typographyInstruction = `CRUCIAL TYPOGRAPHY: Incorporate the typography text "${catchphrase}". This text MUST be drawn in an elegant, cute, hand-drawn script font using colors that perfectly match the mood and palette of the image.`;
      } else if (autoPhrase && !isTemplatePrompt) {
        typographyInstruction = `CRUCIAL TYPOGRAPHY: Invent a short, witty, trademark-free phrase (2-4 words, e.g., "Tiny Oink") related to the instruction, and incorporate it as typography text. This text MUST be drawn in an elegant, cute, hand-drawn script font using colors that perfectly match the mood and palette of the image.`;
      } else {
        typographyInstruction = `STRICT TYPOGRAPHY RULE: DO NOT invent, generate, or add ANY extra text, catchphrases, or typography beyond what is explicitly written in the instruction.`;
      }

      const productTypeDesc = isSticker
        ? 'cute die-cut sticker design (STRICT NEGATIVE: Absolutely NO t-shirts, NO clothing, NO collar lines, NO apparel, NO mockups)'
        : 't-shirt design';
      const productStyleDesc = isSticker
        ? 'vector sticker art, crisp white die-cut border, pure solid white background (#FFFFFF), NO scenery, NO apparel, sticker design style'
        : 'vector art, pure solid white background (#FFFFFF), NO scenery, t-shirt design style';

      let contentsArray: any[] = [];
      if (styleData) {
        console.log(`🎨 Applying style: ${styleData.name}`);
        if (base64Data) {
          contentsArray = [
            `You are an expert prompt engineer. The user wants to create a new ${productTypeDesc} based on the FIRST image (concept), with the instruction: "${prompt}". ${affinityInstruction} ${typographyInstruction} IMPORTANT: Match the exact artistic style, coloring, texture, and mood of the SECOND image (style reference), as well as these style instructions: "${styleData.style_prompt}". Generate a highly detailed prompt for an image generator (like ${productStyleDesc}) that captures the essence of the first image but completely applies the style of the second image. CRITICAL INSTRUCTION: You must append this strict rule to the prompt: The image MUST have a pure solid white background (#FFFFFF). NEVER generate any background colors, gradients, or scenery. Return ONLY the new prompt string.`,
            { inlineData: { data: base64Data, mimeType: 'image/jpeg' } },
            { inlineData: { data: styleData.image_url.replace(/^data:image\/\w+;base64,/, ""), mimeType: 'image/jpeg' } }
          ];
        } else {
          contentsArray = [
            `You are an expert prompt engineer. The user wants to create a new ${productTypeDesc} based on the instruction: "${prompt}". ${affinityInstruction} ${typographyInstruction} IMPORTANT: Match the exact artistic style, coloring, texture, and mood of the provided reference image, as well as these style instructions: "${styleData.style_prompt}". Generate a highly detailed prompt for an image generator (like ${productStyleDesc}) that applies the instruction while strictly following the style reference. CRITICAL INSTRUCTION: You must append this strict rule to the prompt: The image MUST have a pure solid white background (#FFFFFF). NEVER generate any background colors, gradients, or scenery. Return ONLY the new prompt string.`,
            { inlineData: { data: styleData.image_url.replace(/^data:image\/\w+;base64,/, ""), mimeType: 'image/jpeg' } }
          ];
        }
      } else {
        if (base64Data) {
          contentsArray = [
            `Analyze this reference image. The user wants to create a new ${productTypeDesc} based on this, with the following instruction: "${prompt}". ${affinityInstruction} ${typographyInstruction} Generate a highly detailed prompt for an image generator (like ${productStyleDesc}) that captures the essence of the reference image but applies the user's instruction. CRITICAL INSTRUCTION: You must append this strict rule to the prompt: The image MUST have a pure solid white background (#FFFFFF). NEVER generate any background colors, gradients, or scenery. Return ONLY the new prompt string.`,
            { inlineData: { data: base64Data, mimeType: 'image/jpeg' } }
          ];
        } else {
          contentsArray = [
            `You are an expert prompt engineer. Generate a highly detailed prompt for an image generator (like ${productStyleDesc}) based on this instruction: "${prompt}". ${affinityInstruction} ${typographyInstruction} CRITICAL INSTRUCTION: You must append this strict rule to the prompt: The image MUST have a pure solid white background (#FFFFFF). NEVER generate any background colors, gradients, or scenery. Return ONLY the new prompt string.`
          ];
        }
      }

      // 1. Generate new prompt based on image(s) + user prompt
      if (isTemplatePrompt) {
        newPrompt = prompt;
      } else {
        const promptResponse = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: contentsArray
        });
        newPrompt = promptResponse.text?.trim() || prompt;
      }

      // 2. Generate SEO Content (use presetTitle if provided)
      if (presetTitle) {
        productInfo.title = presetTitle;
      } else {
        const seoPrompt = isSticker
          ? `Please create an Etsy digital sticker / die-cut vinyl decal product title and 13 SEO tags for a design described as: '${newPrompt}'. STRICT NEGATIVE RULES: Absolutely NO t-shirt, shirt, tee, clothing, hoodie, apparel, or wearable words anywhere in the title or tags. Use sticker, decal, die-cut, vinyl, digital png, clipart words ONLY. Format as JSON with keys 'title' and 'tags'.`
          : `Please create an Etsy t-shirt product title and 13 SEO tags for a design described as: '${newPrompt}'. Format as JSON with keys 'title' and 'tags'.`;

        const textResponse = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: seoPrompt,
          config: { responseMimeType: 'application/json' }
        });
        const productInfoText = textResponse.text;
        productInfo = productInfoText ? JSON.parse(productInfoText) : productInfo;
      }
    }

    const finalTitle = presetTitle || productInfo.title;

    if (!isTemplatePrompt) {
      newPrompt = buildEnforced2DVectorPrompt(newPrompt, spellingInstruction, isSticker);
    } else {
      newPrompt = newPrompt
        .replace(/\bt-shirt graphic illustration\b/gi, 'sticker illustration')
        .replace(/\bt-shirt design\b/gi, 'sticker design')
        .replace(/\bt-shirt\b/gi, 'sticker');
    }

    let newImageUrl = `https://placehold.co/800x800/eff6ff/1d4ed8?text=Image+Derived+Preview`;
    let verificationInfo: any = null;
    let totalAttempts = 1;

    if (process.env.GEMINI_API_KEY) {
      try {
        console.log(`🎨 Drawing derived image with Imagen 4.0 & Gemini Vision OCR Verification (isSticker: ${isSticker})...`);
        const result = await generateImageWithVisionRetry(ai, newPrompt, catchphrase || undefined, 2, isSticker);
        newImageUrl = result.imageUrl;
        verificationInfo = result.verification;
        totalAttempts = result.totalAttempts;
      } catch (imgError) {
        console.error("Imagen generation failed:", imgError);
      }
    }
    
    const newHash = crypto.createHash('md5').update(newPrompt + Date.now().toString()).digest('hex');
    const styleNameUsed = styleData ? styleData.name : (styleId ? '지정 화풍' : '이미지 맞춤 화풍');

    let stickerSub: string | null = null;
    if (isSticker) {
      if (lowerScan.includes('dessert') || lowerScan.includes('디저트')) {
        stickerSub = 'dessert';
      } else if (lowerScan.includes('socialbattery') || lowerScan.includes('social-battery') || lowerScan.includes('사회적 배터리')) {
        stickerSub = 'socialbattery';
      } else if (lowerScan.includes('hangul') || lowerScan.includes('한글')) {
        stickerSub = 'hangul';
      } else if (lowerScan.includes('booktok') || lowerScan.includes('북톡') || lowerScan.includes('kindle') || lowerScan.includes('킨들') || lowerScan.includes('독서')) {
        stickerSub = 'booktok';
      } else if (lowerScan.includes('christmas') || lowerScan.includes('크리스마스')) {
        stickerSub = 'christmas';
      } else if (lowerScan.includes('halloween') || lowerScan.includes('할로윈')) {
        stickerSub = 'halloween';
      } else if (lowerScan.includes('thanksgiving') || lowerScan.includes('추수감사절')) {
        stickerSub = 'thanksgiving';
      } else if (lowerScan.includes('fresh-aquarium') || lowerScan.includes('freshaquarium') || lowerScan.includes('열대어어항') || lowerScan.includes('열대어 어항') || lowerScan.includes('freshwater')) {
        stickerSub = 'freshaquarium';
      } else if (lowerScan.includes('salt-aquarium') || lowerScan.includes('saltaquarium') || lowerScan.includes('해수어항') || lowerScan.includes('해수 어항') || lowerScan.includes('saltwater')) {
        stickerSub = 'saltaquarium';
      } else if (lowerScan.includes('vivarium') || lowerScan.includes('비바리움')) {
        stickerSub = 'vivarium';
      } else if (lowerScan.includes('terrarium') || lowerScan.includes('테라리움')) {
        stickerSub = 'terrarium';
      } else {
        stickerSub = 'booktok';
      }
    }

    const newDesignData = {
      prompt_hash: newHash,
      topic: finalTitle,
      prompt: newPrompt,
      title: finalTitle,
      tags: productInfo.tags || ['sticker', 'etsy', 'digital download'],
      image_url: newImageUrl,
      created_at: new Date().toISOString(),
      design_type: isSticker ? 'sticker' : 'pod',
      sticker_sub: stickerSub,
      stickerPresetId: stickerPresetId || undefined,
      status: 'success',
      reference_image_used: !!base64Data,
      feedback_applied: prompt,
      catchphrase: catchphrase || null,
      style_name: styleNameUsed,
      spelling_verified: verificationInfo ? verificationInfo.isSpellingCorrect : true,
      spelling_has_text: verificationInfo ? Boolean(verificationInfo.hasText) : false,
      spelling_detected_text: verificationInfo ? (verificationInfo.hasText ? verificationInfo.detectedText : '') : '',
      spelling_attempts: totalAttempts,
      spelling_typo_details: verificationInfo ? verificationInfo.typoDetails : '',
      is_deleted: false,
    };

    if (!isPreview && process.env.FIREBASE_PROJECT_ID) {
      const designRef = db.collection('designs').doc(newHash);
      await designRef.set(newDesignData);
    }

    return NextResponse.json({ 
      success: true, 
      data: { id: newHash, ...newDesignData } 
    });

  } catch (error: any) {
    console.error('Error generating from image:', error);
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}
