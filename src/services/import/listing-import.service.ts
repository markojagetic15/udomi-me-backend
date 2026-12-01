import {
  HttpException,
  HttpStatus,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import Anthropic from '@anthropic-ai/sdk';
import { readFile } from 'fs/promises';
import { basename, join } from 'path';
import { Category } from '@domain/listing/Category.enum';
import { UPLOAD_DIR } from '@shared/upload-dir';
import { UserService } from '../user/user.service';

const MODEL = 'claude-opus-5-5';
const MAX_IMAGES = 4;
const OWN_UPLOAD = /^\/api\/uploads\/[0-9a-f-]{36}\.webp$/;

// Everything Claude may fill in. Empty string / false = not stated in the post.
const FIELDS = {
  listing_type: { type: 'string', enum: ['adoption', 'lost', 'found'] },
  title: {
    type: 'string',
    description:
      "Short title, max 60 characters, usually the pet's name and a few words (e.g. 'Luna - mirna mačka traži dom').",
  },
  description: {
    type: 'string',
    description:
      "The post's text, cleaned up for a listing: keep the shelter's wording and every fact, drop hashtags, emoji spam and share requests. Max 2000 characters.",
  },
  category: { type: 'string', enum: Object.values(Category) },
  gender: { type: 'string', enum: ['male', 'female', 'unknown'] },
  date_of_birth: {
    type: 'string',
    description:
      'YYYY-MM-DD. Estimate from stated age (e.g. "2 godine" -> today minus 2 years, day 01). Empty string if age is unknown.',
  },
  breed: {
    type: 'string',
    description: 'Breed or "mješanac"; empty if unknown.',
  },
  weight_kg: {
    type: 'number',
    description: 'Weight in kg if stated, else 0.',
  },
  is_vaccinated: { type: 'boolean' },
  is_sterilized: { type: 'boolean', description: 'Spayed/neutered/kastriran.' },
  is_microchipped: { type: 'boolean' },
  good_with_kids: { type: 'boolean' },
  good_with_dogs: { type: 'boolean' },
  good_with_cats: { type: 'boolean' },
  is_urgent: {
    type: 'boolean',
    description: 'Post says it is urgent (hitno).',
  },
  medical_notes: {
    type: 'string',
    description: 'Health conditions, treatments, special needs; empty if none.',
  },
  city: {
    type: 'string',
    description: 'City/town in Croatia; empty if unknown.',
  },
  phone_number: {
    type: 'string',
    description: 'Contact phone exactly as written; empty if none.',
  },
  email: { type: 'string', description: 'Contact email; empty if none.' },
} as const;

export type ImportedListing = {
  listing_type: 'adoption' | 'lost' | 'found';
  title: string;
  description: string;
  category: Category;
  gender: 'male' | 'female' | 'unknown';
  date_of_birth: string;
  breed: string;
  weight_kg: number;
  is_vaccinated: boolean;
  is_sterilized: boolean;
  is_microchipped: boolean;
  good_with_kids: boolean;
  good_with_dogs: boolean;
  good_with_cats: boolean;
  is_urgent: boolean;
  medical_notes: string;
  city: string;
  phone_number: string;
  email: string;
};

const SYSTEM = `You turn a Croatian animal shelter's social media post (Facebook/Instagram) or website text about ONE animal into fields for a pet adoption listing on Udomi me.

Only use what the post and photos say or clearly show. Booleans are true only when the post states it (photos may settle species and sex only when obvious). Write title and description in the post's language (usually Croatian). If the post covers several animals, describe the first one and mention the others exist in the description's last line.`;

// Admin tool: Claude reads a pasted post (plus already-uploaded photos) and
// returns listing fields for the admin to review before publishing.
@Injectable()
export class ListingImportService {
  private client: Anthropic | null = null;

  constructor(private readonly userService: UserService) {}

  private getClient() {
    if (!process.env.ANTHROPIC_API_KEY)
      throw new HttpException(
        'IMPORT_NOT_CONFIGURED',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    this.client ??= new Anthropic();
    return this.client;
  }

  private async images(urls: string[]) {
    const own = urls.filter((u) => OWN_UPLOAD.test(u)).slice(0, MAX_IMAGES);
    const blocks: Anthropic.Beta.BetaImageBlockParam[] = [];
    for (const url of own) {
      try {
        const data = await readFile(join(UPLOAD_DIR, basename(url)));
        blocks.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/webp',
            data: data.toString('base64'),
          },
        });
      } catch {
        // Deleted/unknown upload: just import without it.
      }
    }
    return blocks;
  }

  async parse(token: string, text: string, imageUrls: string[] = []) {
    await this.userService.requireAdmin(token);
    const client = this.getClient();
    const today = new Date().toISOString().slice(0, 10);

    let response: Anthropic.Beta.BetaMessage;
    try {
      response = await client.beta.messages.create({
        model: MODEL,
        // On a safety-classifier decline, retry on a fallback model.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        max_tokens: 16000,
        output_config: {
          effort: 'low',
          format: {
            type: 'json_schema',
            schema: {
              type: 'object',
              properties: FIELDS,
              required: Object.keys(FIELDS),
              additionalProperties: false,
            },
          },
        },
        system: SYSTEM,
        messages: [
          {
            role: 'user',
            content: [
              ...(await this.images(imageUrls)),
              {
                type: 'text',
                text: `Today is ${today}.\n\n<post>\n${text}\n</post>`,
              },
            ],
          },
        ],
      });
    } catch (e) {
      if (e instanceof Anthropic.APIError)
        console.error(`Listing import failed (${e.status}):`, e.message);
      else console.error('Listing import failed:', e);
      throw new HttpException('IMPORT_FAILED', HttpStatus.BAD_GATEWAY);
    }

    if (response.stop_reason === 'refusal')
      throw new UnprocessableEntityException('IMPORT_FAILED');
    const block = response.content.find((b) => b.type === 'text');
    try {
      return JSON.parse(
        block?.type === 'text' ? block.text : '',
      ) as ImportedListing;
    } catch {
      throw new HttpException('IMPORT_FAILED', HttpStatus.BAD_GATEWAY);
    }
  }
}
